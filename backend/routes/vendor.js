const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Notification = require('../models/Notification');
const upload = require('../middleware/upload');
const { protect, authorize } = require('../middleware/auth');

const mongoose = require('mongoose');
const Bill = require('../models/Bill');
const InstituteFund = require('../models/InstituteFund');
const { recordAccountEvent } = require('../utils/accountAudit');
const { notifyKycReviewers } = require('../utils/kyc');
const { getInstituteFund } = require('../utils/fund');
const { toPaise, paymentError, validId, balanceAtLeast, adjustBalance, lockStudentWallet } = require('../utils/payment');

router.post('/bills', protect, authorize('vendor'), async (req, res, next) => {
  try {
    const paise = toPaise(req.body.amount);
    if (!paise) throw paymentError(400, 'Enter a positive amount with up to two decimal places.');
    if (req.user.kycStatus !== 'approved' || req.user.status !== 'active') {
      throw paymentError(403, 'An active, verified vendor account is required.');
    }
    const description = typeof req.body.description === 'string' ? req.body.description.trim().slice(0, 250) : '';
    const bill = await Bill.create({
      vendor: req.user.id, amount: paise / 100, description: description || 'Canteen bill',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    res.status(201).json({ success: true, bill: bill.toSummary() });
  } catch (err) {
    next(err);
  }
});

router.post('/bills/:id/cancel', protect, authorize('vendor'), async (req, res, next) => {
  try {
    if (!validId(req.params.id)) throw paymentError(404, 'Bill not found.');
    const owner = { _id: req.params.id, vendor: req.user.id };
    const now = new Date();
    const canceled = await Bill.findOneAndUpdate(
      { ...owner, payment: null, canceledAt: null, expiresAt: { $gt: now } },
      { $set: { canceledAt: now } },
      { new: true }
    );
    const bill = canceled || await Bill.findOne(owner);
    if (!bill) throw paymentError(404, 'Bill not found.');
    res.json({ success: true, bill: bill.toSummary() });
  } catch (err) {
    next(err);
  }
});

// @desc    Register or update bank details
// @route   POST /api/vendor/bank-details
// @access  Private (Vendor)
router.post('/bank-details', protect, authorize('vendor'), async (req, res) => {
  try {
    const accountNo = typeof req.body.accountNo === 'string' ? req.body.accountNo.trim() : '';
    const ifsc = typeof req.body.ifsc === 'string' ? req.body.ifsc.trim().toUpperCase() : '';
    const bankName = typeof req.body.bankName === 'string' ? req.body.bankName.trim() : '';
    if (!/^\d{6,20}$/.test(accountNo) || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) || !bankName || bankName.length > 100) {
      return res.status(400).json({ success: false, error: 'Enter a bank name, valid account number and an 11-character IFSC.' });
    }
    if (req.user.kycStatus !== 'approved' || req.user.status !== 'active') {
      return res.status(403).json({ success: false, error: 'An active, verified vendor account is required.' });
    }

    const user = await mongoose.connection.transaction(async session => {
      const updated = await User.findOneAndUpdate({ _id: req.user.id, role: 'vendor', status: 'active', kycStatus: 'approved' },
        { $set: { bankDetails: { accountNo, ifsc, bankName } } }, { new: true, session });
      if (!updated) return null;
      await recordAccountEvent({ account: updated.id, actor: req.user.id, action: 'Bank details updated' }, session);
      return updated;
    });
    if (!user) return res.status(403).json({ success: false, error: 'An active, verified vendor account is required.' });

    res.status(200).json({
      success: true,
      message: 'Bank details updated successfully',
      bankDetails: user.bankDetails,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Server error. Failed to save bank details.' });
  }
});

// @desc    Upload / Re-submit KYC Documents
// @route   POST /api/vendor/upload-kyc
// @access  Private (Vendor)
router.post('/upload-kyc', protect, authorize('vendor'), upload.single('kycDocument'), async (req, res, next) => {
  try {
    if (!req.file) throw paymentError(400, 'Choose an identity document to upload.');
    const kycDocument = req.file.path?.startsWith('http') ? req.file.path : `/uploads/${req.file.filename}`;
    const updated = await mongoose.connection.transaction(async session => {
      const account = await User.findOneAndUpdate(
        { _id: req.user.id, $or: [
          { kycStatus: 'rejected' },
          { kycStatus: 'pending', kycDocument: { $in: ['', null] } },
        ] },
        {
          $set: { kycStatus: 'pending', kycDocument, kycVerifiedBy: null, kycSubmittedAt: new Date(), kycRejectionReason: '' },
          $unset: { kycReviewedAt: '' },
        },
        { new: true, session }
      );
      if (!account) throw paymentError(409, 'Your document is already under review or approved.');
      await recordAccountEvent({ account: account.id, actor: account.id, action: 'Identity document submitted' }, session);
      return account;
    });
    await notifyKycReviewers(updated);
    res.json({ success: true, kycStatus: updated.kycStatus, kycDocument });
  } catch (err) {
    next(err);
  }
});

// @desc    Get Vendor Stats (Earnings, Wallet Balance, KYC Status)
// @route   GET /api/vendor/stats
// @access  Private (Vendor)
router.get('/stats', protect, authorize('vendor'), async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Vendor profile not found' });
    }

    // Get number of payments received
    const salesCount = await Transaction.countDocuments({
      receiver: req.user.id,
      type: 'pay',
      status: 'success',
    });

    res.status(200).json({
      success: true,
      stats: {
        walletBalance: user.walletBalance,
        totalEarnings: user.totalEarnings,
        kycStatus: user.kycStatus,
        kycDocument: user.kycDocument,
        bankDetails: user.bankDetails,
        salesCount,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Server error. Failed to fetch stats.' });
  }
});

// @desc    Redeem earnings to bank account
// @route   POST /api/vendor/redeem
// @access  Private (Vendor)
router.post('/redeem', protect, authorize('vendor'), async (req, res, next) => {
  try {
    const { amount, mpin, requestId } = req.body;
    const paise = toPaise(amount);
    if (!paise) throw paymentError(400, 'Enter a positive amount with up to two decimal places.');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      throw paymentError(400, 'Invalid payout request ID.');
    }
    const vendor = await User.findById(req.user.id).select('+mpin');
    if (typeof mpin !== 'string' || !/^\d{4}$/.test(mpin) || !await vendor?.matchMpin(mpin)) {
      throw paymentError(401, 'Incorrect security MPIN.');
    }

    const rupees = paise / 100;
    const result = await mongoose.connection.transaction(async session => {
      if (requestId) {
        const existing = await Transaction.findOne({ sender: vendor.id, requestId }).session(session);
        if (existing) {
          if (existing.type !== 'redeem' || existing.amount !== rupees) throw paymentError(409, 'This request ID is already in use.');
          const current = await User.findById(vendor.id).select('walletBalance').session(session);
          return { transaction: existing, walletBalance: current.walletBalance };
        }
      }

      const current = await User.findById(vendor.id).select('+mpin').session(session);
      if (!current || current.kycStatus !== 'approved' || current.status !== 'active') {
        throw paymentError(403, 'An active, verified vendor account is required.');
      }
      if (current.mpin !== vendor.mpin) throw paymentError(401, 'Incorrect security MPIN.');
      const { accountNo, ifsc, bankName } = current.bankDetails || {};
      if (!accountNo || !ifsc || !bankName) throw paymentError(400, 'Save your bank details before requesting a payout.');

      const updated = await User.findOneAndUpdate(
        { _id: vendor.id, status: 'active', kycStatus: 'approved', mpin: vendor.mpin, ...balanceAtLeast('walletBalance', rupees) },
        adjustBalance({ walletBalance: -rupees }), { new: true, session }
      );
      if (!updated) throw paymentError(400, 'The payout exceeds your available balance.');

      const transaction = new Transaction({
        sender: vendor.id, amount: rupees, type: 'redeem', status: 'pending', requestId,
        description: `Bank payout (${bankName} · •••• ${accountNo.slice(-4)})`,
        payoutBank: { bankName, accountNo, ifsc },
      });
      await transaction.save({ session });
      const publicTransaction = transaction.toObject();
      delete publicTransaction.payoutBank;
      return { transaction: publicTransaction, walletBalance: updated.walletBalance, created: true };
    });

    if (result.created) {
      try {
        const reviewers = await User.find({ role: 'admin', status: 'active' }).select('_id').lean();
        await Notification.create([
          { recipient: vendor.id, title: 'Payout requested', message: `Your ₹${rupees.toFixed(2)} payout is pending review.`, type: 'transaction' },
          ...reviewers.map(reviewer => ({
            recipient: reviewer._id, title: 'Vendor payout ready for review',
            message: `${vendor.name} requested a ₹${rupees.toFixed(2)} payout.`, type: 'transaction',
          })),
        ]);
      } catch (err) {
        console.error('Could not notify payout reviewers:', err.message);
      }
    }

    res.json({ success: true, transaction: result.transaction, walletBalance: result.walletBalance });
  } catch (err) {
    next(err);
  }
});

router.post('/refund-student', protect, authorize('vendor'), async (req, res, next) => {
  try {
    const { transactionId, amount, mpin, requestId } = req.body;
    const paise = toPaise(amount);
    if (!validId(transactionId) || !paise) {
      throw paymentError(400, 'Select an original payment and enter a valid refund amount.');
    }
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      throw paymentError(400, 'Invalid refund request ID.');
    }
    const vendor = await User.findById(req.user.id).select('+mpin');
    if (!vendor || vendor.kycStatus !== 'approved' || vendor.status !== 'active') {
      throw paymentError(403, 'An active, verified vendor account is required.');
    }
    if (typeof mpin !== 'string' || !await vendor.matchMpin(mpin)) {
      throw paymentError(401, 'Incorrect security MPIN.');
    }

    const institute = await getInstituteFund();
    const result = await mongoose.connection.transaction(async session => {
      if (requestId) {
        const existing = await Transaction.findOne({ sender: vendor.id, requestId }).session(session);
        if (existing) return { transaction: existing };
      }
      const payment = await Transaction.findOne({
        _id: transactionId, receiver: vendor.id, type: 'pay', status: 'success',
      }).session(session);
      if (!payment?.sender) throw paymentError(404, 'Payment not found.');
      if (payment.feeAdjustmentPaise === undefined) {
        const legacyRefund = await Transaction.exists({
          sender: vendor.id, receiver: payment.sender, type: 'refund', originalPayment: { $exists: false },
        }).session(session);
        if (legacyRefund) throw paymentError(409, 'An older refund for this student needs to be reconciled before refunding this payment.');
      }

      const paidPaise = Math.round(payment.amount * 100);
      if (paise > paidPaise - payment.refundedPaise) {
        throw paymentError(400, 'Refund amount exceeds the remaining amount on this payment.');
      }
      await lockStudentWallet(payment.sender, session, { status: 'active' });
      payment.refundedPaise += paise;
      await payment.save({ session });

      const rupees = paise / 100;
      const updated = await User.findOneAndUpdate(
        { _id: vendor.id, status: 'active', kycStatus: 'approved', mpin: vendor.mpin, ...balanceAtLeast('walletBalance', rupees) },
        adjustBalance({ walletBalance: -rupees }), { new: true, session }
      );
      if (!updated) {
        if (!await User.exists({ _id: vendor.id, mpin: vendor.mpin }).session(session)) {
          throw paymentError(401, 'Incorrect security MPIN.');
        }
        throw paymentError(400, 'Insufficient vendor wallet balance.');
      }
      const credited = await InstituteFund.updateOne({ _id: institute.id }, adjustBalance({ balance: rupees }), { session });
      if (!credited.modifiedCount) throw paymentError(409, 'Institute fund is unavailable.');

      const transaction = new Transaction({
        sender: vendor.id, receiver: payment.sender, amount: rupees, type: 'refund',
        originalPayment: payment.id, requestId,
        description: `Refund for ${payment.transaction_id}`,
        feeAdjustmentPaise: payment.feeAdjustmentPaise === undefined ? undefined : -paise,
      });
      await transaction.save({ session });
      return { transaction, walletBalance: updated.walletBalance };
    });
    if (result.walletBalance !== undefined) {
      await Notification.create({
        recipient: result.transaction.receiver, title: 'Purchase refunded',
        message: `₹${result.transaction.amount} refunded by ${vendor.name}.`, type: 'transaction',
      }).catch(err => console.error('Failed to save refund notification:', err.message));
    }
    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
