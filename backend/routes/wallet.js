const express = require('express');
const router = express.Router();
const User = require('../models/User');
const upload = require('../middleware/upload');
const Transaction = require('../models/Transaction');
const { protect, authorize } = require('../middleware/auth');

const mongoose = require('mongoose');
const Bill = require('../models/Bill');
const InstituteFund = require('../models/InstituteFund');
const { getInstituteFund } = require('../utils/fund');
const { notifyKycReviewers } = require('../utils/kyc');
const { statementWriter } = require('../utils/statement');
const { recordAccountEvent } = require('../utils/accountAudit');
const { getStudentFeeTotal, getStudentDailySpending, studentSpendingDay, STUDENT_DAILY_LIMIT_PAISE } = require('../utils/fees');
const { toPaise, paymentError, validId, balanceAtLeast, adjustBalance, lockStudentWallet, vendorBillPayer } = require('../utils/payment');
const { accountUsername, usernameLookup } = require('../utils/username');

router.get('/bills/:id', protect, authorize('student', 'vendor'), async (req, res, next) => {
  try {
    if (!validId(req.params.id)) throw paymentError(404, 'Bill not found.');
    const query = { _id: req.params.id };
    if (req.user.role === 'vendor') query.vendor = req.user.id;
    const bill = await Bill.findOne(query).populate('vendor', 'name username role');
    if (!bill || !bill.vendor) throw paymentError(404, 'Bill not found.');
    const payer = req.user.role === 'vendor' ? await vendorBillPayer(bill) : undefined;
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, bill: {
      ...bill.toSummary(), vendorName: bill.vendor.name, vendorUsername: accountUsername(bill.vendor), payer,
    } });
  } catch (err) {
    next(err);
  }
});

router.post('/transfer', protect, authorize('student'), async (req, res, next) => {
  try {
    const { receiverEmail, receiverUsername, amount, description, mpin, billId, requestId } = req.body;
    const amountPaise = billId ? null : toPaise(amount);
    const manualRecipient = receiverUsername !== undefined ? usernameLookup(receiverUsername, 'vendor')
      : typeof receiverEmail === 'string' && receiverEmail.trim() ? { email: receiverEmail.trim() } : null;
    if (billId ? !validId(billId) : !amountPaise || !manualRecipient) {
      throw paymentError(400, 'Enter a valid vendor and amount, or scan a bill QR.');
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      throw paymentError(400, 'Invalid payment request ID.');
    }
    if (req.user.status === 'frozen') throw paymentError(403, 'Your wallet has been frozen.');
    if (req.user.kycStatus !== 'approved') throw paymentError(403, 'Your student ID must be approved before you can pay.');

    const sender = await User.findById(req.user.id).select('+mpin');
    if (typeof mpin !== 'string' || !await sender?.matchMpin(mpin)) {
      throw paymentError(401, 'Incorrect security MPIN.');
    }
    const institute = await getInstituteFund();
    const result = await mongoose.connection.transaction(async session => {
      if (requestId) {
        const existing = await Transaction.findOne({ sender: sender.id, requestId }).session(session);
        if (existing) return { transaction: existing };
      }

      const bill = billId ? await Bill.findById(billId).session(session) : null;
      if (billId && !bill) throw paymentError(404, 'Bill not found.');
      if (bill?.payment) {
        const existing = await Transaction.findById(bill.payment).session(session);
        if (existing?.sender.equals(sender._id)) return { transaction: existing };
        throw paymentError(409, 'This bill has already been paid.');
      }
      if (bill?.canceledAt) throw paymentError(410, 'This bill was canceled.');
      if (bill && bill.expiresAt <= new Date()) throw paymentError(410, 'This bill has expired.');

      const receiver = await User.findOne({
        ...(bill ? { _id: bill.vendor } : manualRecipient),
        role: 'vendor',
        kycStatus: 'approved',
        status: 'active',
      }).session(session);
      if (!receiver) throw paymentError(400, 'An active, verified vendor is required.');

      const paise = bill ? toPaise(bill.amount) : amountPaise;
      const rupees = paise / 100;
      await lockStudentWallet(sender.id, session, { status: 'active', kycStatus: 'approved', mpin: sender.mpin });
      const paidAt = new Date();
      const spentPaise = await getStudentDailySpending(sender._id, studentSpendingDay(paidAt), session);
      if (paise > Math.max(0, STUDENT_DAILY_LIMIT_PAISE - spentPaise)) {
        throw paymentError(409, 'This payment exceeds your ₹800 daily canteen limit.');
      }
      const transaction = new Transaction({
        sender: sender.id, receiver: receiver.id, amount: rupees, type: 'pay',
        description: bill?.description || (typeof description === 'string' && description.trim().slice(0, 250)) || `Payment to ${receiver.name}`,
        feeAdjustmentPaise: paise, bill: bill?._id, requestId, createdAt: paidAt,
      });

      if (bill) {
        const claimed = await Bill.updateOne(
          { _id: bill.id, payment: null, canceledAt: null, expiresAt: { $gt: new Date() } },
          { $set: { payment: transaction._id } }, { session }
        );
        if (!claimed.modifiedCount) throw paymentError(409, 'This bill is no longer available.');
      }
      const fund = await InstituteFund.findOneAndUpdate(
        { _id: institute.id, ...balanceAtLeast('balance', rupees) },
        adjustBalance({ balance: -rupees }), { new: true, session }
      );
      if (!fund) throw paymentError(400, 'Insufficient institute balance.');
      await User.updateOne({ _id: receiver.id }, adjustBalance({ walletBalance: rupees, totalEarnings: rupees }), { session });
      await transaction.save({ session });
      return { transaction, balance: fund.balance };
    });

    res.json({ success: true, transaction: result.transaction, balance: result.balance });
  } catch (err) {
    next(err);
  }
});

router.get('/fees', protect, authorize('student'), async (req, res, next) => {
  try {
    const day = studentSpendingDay();
    const [totalPaise, dailySpentPaise] = await Promise.all([
      getStudentFeeTotal(req.user._id),
      getStudentDailySpending(req.user._id, day),
    ]);
    // Older Android builds read totalSpentPaise for the same card.
    res.json({ success: true, totalPaise, dailySpentPaise, totalSpentPaise: totalPaise, limitPaise: STUDENT_DAILY_LIMIT_PAISE,
      remainingPaise: Math.max(0, STUDENT_DAILY_LIMIT_PAISE - dailySpentPaise), resetsAt: day.end });
  } catch (err) {
    next(err);
  }
});

router.get('/statement.pdf', protect, authorize('student'), async (req, res, next) => {
  try {
    const totalPaise = await getStudentFeeTotal(req.user._id);
    const rows = Transaction.find({
      $or: [{ sender: req.user._id }, { receiver: req.user._id }],
    })
      .populate('sender receiver', 'name')
      .sort({ createdAt: -1, _id: -1 })
      .lean()
      .cursor();
    const statement = statementWriter(req.user, totalPaise);
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="CampusPay-statement.pdf"',
    });
    res.once('close', () => { rows.close().catch(() => {}); });
    statement.doc.on('error', err => res.destroy(err));
    statement.doc.pipe(res);
    let empty = true;
    for await (const row of rows) {
      if (res.destroyed) return;
      statement.write(row);
      empty = false;
    }
    if (!res.destroyed) statement.end(empty);
  } catch (err) {
    if (res.headersSent) res.destroy(err);
    else next(err);
  }
});

router.post('/kyc-upload', protect, authorize('student'), (req, res, next) => {
  if (req.user.status === 'frozen') {
    return next(paymentError(409, 'A sub-admin reviews frozen wallets using the account records on file.'));
  }
  next();
}, upload.single('kycDocument'), async (req, res, next) => {
  try {
    if (!req.file) throw paymentError(400, 'Select a student ID to upload.');
    const kycDocument = req.file.path?.startsWith('http') ? req.file.path : `/uploads/${req.file.filename}`;
    const updated = await mongoose.connection.transaction(async session => {
      const account = await User.findOneAndUpdate(
        { _id: req.user.id, status: req.user.status, $or: [
          { kycStatus: 'rejected' },
          { kycStatus: 'pending', kycDocument: { $in: ['', null] } },
        ] },
        {
          $set: { kycStatus: 'pending', kycDocument, kycVerifiedBy: null, kycSubmittedAt: new Date(), kycRejectionReason: '' },
          $unset: { kycReviewedAt: '' },
        },
        { new: true, session }
      );
      if (!account) throw paymentError(409, 'Your student ID is already under review or approved.');
      await recordAccountEvent({ account: account.id, actor: account.id, action: 'Identity document submitted' }, session);
      return account;
    });
    await notifyKycReviewers(updated);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// @desc    Get transaction history
// @route   GET /api/wallet/history
// @access  Private (Student/Vendor/Admin)
router.get('/history', protect, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const skip = (page - 1) * limit;

    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 254) : '';
    const { role } = req.user;
    const isStaff = ['admin', 'subadmin'].includes(role);
    let query = {};

    if (req.user.role === 'admin') {
      // Admins see all transactions
      query = {};
    } else if (req.user.role === 'subadmin') {
      // Sub-admins only see transactions where a student is involved
      const studentUsers = await User.find({ role: 'student' }).select('_id');
      const studentIds = studentUsers.map((u) => u._id);
      query = {
        $or: [{ sender: { $in: studentIds } }, { receiver: { $in: studentIds } }]
      };
    } else {
      // Users see only their transactions (as sender or receiver)
      query = {
        $or: [{ sender: req.user.id }, { receiver: req.user.id }],
      };
    }

    if (req.user.role === 'vendor') {
      if (req.query.category === 'sales') query.type = { $in: ['pay', 'refund'] };
      if (req.query.category === 'payouts') query.type = 'redeem';
    }

    if (search) {
      const literal = value => ({ $regex: value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' });
      const filters = [{ name: literal(search) }, { username: literal(search.replace(/^@/, '') || search) }];
      const exactUsername = usernameLookup(search);
      if (exactUsername?._id) filters.push(exactUsername);
      if (isStaff) filters.push({ email: literal(search) });
      if (role === 'vendor') filters.push({ role: 'student', email: literal(search) });
      const matchingUsers = await User.find({ $or: filters }).select('_id');
      const matchingUserIds = matchingUsers.map((u) => u._id);

      // If we already have a restriction, we intersect it
      if (query.$or) {
        const { $or: originalOr, ...filters } = query;
        query = {
          ...filters,
          $and: [
            { $or: originalOr },
            {
              $or: [
                { sender: { $in: matchingUserIds } },
                { receiver: { $in: matchingUserIds } }
              ]
            }
          ]
        };
      } else {
        query = {
          $or: [
            { sender: { $in: matchingUserIds } },
            { receiver: { $in: matchingUserIds } }
          ]
        };
      }
    }

    const identityFields = 'name username role profileImage' + (role === 'student' ? '' : ' email');
    const [total, transactions] = await Promise.all([
      Transaction.countDocuments(query),
      Transaction.find(query)
        .populate('sender', identityFields)
        .populate('receiver', identityFields)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    for (const transaction of transactions) {
      for (const account of [transaction.sender, transaction.receiver]) {
        if (!account) continue;
        account.username = accountUsername(account);
        if (!isStaff && account.role !== 'student') delete account.email;
      }
    }
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      success: true,
      count: transactions.length,
      pagination: {
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        totalTransactions: total,
      },
      transactions,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve transaction history' });
  }
});

module.exports = router;
