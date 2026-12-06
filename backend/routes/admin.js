const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Transaction = require('../models/Transaction');
const Complaint = require('../models/Complaint');
const Notification = require('../models/Notification');
const bcrypt = require('bcryptjs');
const { getStudentFeeTotal } = require('../utils/fees');
const { validId, paymentError, toPaise, adjustBalance } = require('../utils/payment');
const mongoose = require('mongoose');
const { protect, authorize } = require('../middleware/auth');

// Apply protection & authorization to all routes in this file
router.use(protect);
router.use(authorize('admin', 'subadmin'));

// Helper: Hashing MPIN
const hashValue = async (val) => {
  const salt = await bcrypt.genSalt(10);
  return await bcrypt.hash(val, salt);
};

/* ==========================================================================
   USER MANAGEMENT
   ========================================================================== */

// @desc    Get all students and vendors
// @route   GET /api/admin/users
router.get('/users', async (req, res) => {
  try {
    const { role, search, status, view } = req.query;
    const isSubadmin = req.user.role === 'subadmin';
    const paged = isSubadmin && ['directory', 'reviews'].includes(view);
    const query = {};
    if (isSubadmin) query.role = 'student';
    else if (typeof role === 'string') query.role = role;

    if (typeof status === 'string') query.status = status;
    if (typeof search === 'string' && search.trim()) {
      const literal = search.trim().slice(0, 120).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.$or = [{ name: { $regex: literal, $options: 'i' } }, { email: { $regex: literal, $options: 'i' } }];
    }

    if (isSubadmin && view === 'reviews') {
      query.kycStatus = 'pending';
      query.kycDocument = { $exists: true, $nin: ['', null] };
      query.$and = [{ $or: [{ status: { $ne: 'frozen' } }, { $expr: { $eq: ['$kycDocument', '$walletReviewDocument'] } }] }];
    }

    const matches = User.find(query);
    const directoryFields = 'name email role status createdAt kycStatus kycSubmittedAt kycReviewedAt kycRejectionReason';
    const fields = isSubadmin ? directoryFields : directoryFields + ' updatedAt walletBalance totalEarnings profileImage';
    matches.select(view === 'directory' ? fields : fields + ' kycDocument');
    if (paged && view === 'reviews') matches.sort({ kycSubmittedAt: 1, createdAt: 1, _id: 1 });
    else matches.sort({ createdAt: -1, _id: -1 });

    if (paged) {
      const page = Math.max(1, Math.min(10000, Number.parseInt(req.query.page, 10) || 1));
      const limit = 25;
      const [total, users] = await Promise.all([
        User.countDocuments(query), matches.skip((page - 1) * limit).limit(limit).lean(),
      ]);
      return res.json({ success: true, count: users.length, users, page, hasMore: page * limit < total });
    }

    let users = await matches;
    if (!isSubadmin && role === 'subadmin') {
      users = await Promise.all(
        users.map(async (u) => {
          const kycVerifiedCount = await User.countDocuments({ kycVerifiedBy: u._id });
          const complaintsSolvedCount = await Complaint.countDocuments({ resolvedBy: u._id, status: 'resolved' });

          const uObj = u.toObject();
          uObj.kycVerifiedCount = kycVerifiedCount;
          uObj.complaintsSolvedCount = complaintsSolvedCount;
          return uObj;
        })
      );
    }

    res.status(200).json({ success: true, count: users.length, users });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve users' });
  }
});

router.get('/users/:id/fees', async (req, res, next) => {
  try {
    if (!validId(req.params.id)) throw paymentError(404, 'Student not found.');
    const student = await User.findOne({ _id: req.params.id, role: 'student' }).select('_id');
    if (!student) throw paymentError(404, 'Student not found.');
    res.json({ success: true, totalPaise: await getStudentFeeTotal(student._id) });
  } catch (err) {
    next(err);
  }
});

// @desc    Freeze / Suspend / Activate user accounts
// @route   POST /api/admin/users/status
router.post('/users/status', async (req, res) => {
  try {
    const { userId, status, expectedStatus } = req.body;
    const states = ['active', 'suspended', 'frozen'];
    if (!validId(userId) || !states.includes(status) || (expectedStatus !== undefined && !states.includes(expectedStatus))) {
      return res.status(400).json({ success: false, error: 'Invalid account status update.' });
    }

    const match = { _id: userId };
    if (req.user.role === 'subadmin') match.role = 'student';
    const target = await User.findOne(match).select('status role');
    if (!target) return res.status(404).json({ success: false, error: 'User not found.' });
    if (expectedStatus !== undefined && expectedStatus !== target.status) {
      return res.status(409).json({ success: false, error: 'The account changed. Refresh the directory before trying again.' });
    }
    const freezingStudent = target.role === 'student' && status === 'frozen' && target.status !== 'frozen';
    if (freezingStudent && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Only an admin can freeze a student wallet.' });
    }
    if (freezingStudent && target.status !== 'active') {
      return res.status(409).json({ success: false, error: 'Only an active student wallet can be frozen.' });
    }
    if (target.role === 'student' && target.status === 'frozen') {
      return res.status(409).json({ success: false, error: 'A sub-admin must approve a newly submitted ID to unlock this wallet.' });
    }

    const user = await User.findOneAndUpdate(
      { ...match, status: target.status },
      freezingStudent ? {
        $set: { status, kycStatus: 'rejected', kycRejectionReason: 'Upload a new student ID for a wallet review.' },
        $unset: { kycReviewedAt: 1, kycVerifiedBy: 1, walletReviewDocument: 1 },
      } : { $set: { status } }, { new: true }
    ).select('name email role status');
    if (!user) return res.status(409).json({ success: false, error: 'The account changed. Refresh the student list before trying again.' });

    // Notify the user about status changes
    try {
      if (target.status !== status) await Notification.create({
        recipient: user._id,
        title: freezingStudent ? 'Student wallet frozen' : 'Account Status Update',
        message: freezingStudent ? 'Upload a new student ID in the app so a sub-admin can review and unlock your wallet.'
          : `Your account status has been updated to ${status.toUpperCase()} by the administrator.`,
        type: 'system',
      });
    } catch (err) {
      console.error('Failed to create status notification:', err);
    }

    res.status(200).json({
      success: true,
      message: `Account status set to ${status.toUpperCase()}.`,
      user,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to modify account status' });
  }
});

// @desc    Admin Reset Student MPIN (DISABLED)
// @route   POST /api/admin/users/reset-mpin
router.post('/users/reset-mpin', async (req, res) => {
  return res.status(403).json({ success: false, error: 'MPIN resets by administrators are no longer permitted to protect student security.' });
});

/* ==========================================================================
   SUB-ADMIN MANAGEMENT (Admin only)
   ========================================================================== */

// @desc    Create a sub-admin
// @route   POST /api/admin/subadmins
router.post('/subadmins', authorize('admin'), async (req, res) => {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const { password } = req.body;
    if (!name || name.length > 100 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Enter a name and valid email address.' });
    }
    if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Use a password with at least 8 characters and at most 72 bytes.' });
    }

    const exists = await User.exists({ email }).collation({ locale: 'en', strength: 2 });
    if (exists) {
      return res.status(409).json({ success: false, error: 'Email already registered' });
    }

    const subadmin = await User.create({
      name,
      email,
      password,
      role: 'subadmin',
      isVerified: true, // Auto-verified
      kycStatus: 'approved',
    });

    res.status(201).json({
      success: true,
      message: 'Sub-admin created successfully',
      subadmin: {
        id: subadmin._id,
        name: subadmin.name,
        email: subadmin.email,
        role: subadmin.role,
      },
    });
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, error: 'Email already registered' });
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to create sub-admin' });
  }
});

/* ==========================================================================
   KYC MANAGEMENT
   ========================================================================== */

// @desc    Approve / Reject user KYC document
// @route   POST /api/admin/kyc-approve
router.post('/kyc-approve', async (req, res, next) => {
  try {
    const { vendorId, action, rejectionReason, document } = req.body;
    if (!validId(vendorId) || !['approve', 'reject'].includes(action)) {
      throw paymentError(400, 'Choose a valid identity submission and review decision.');
    }

    const role = req.user.role === 'subadmin' ? 'student' : { $in: ['student', 'vendor'] };
    const target = await User.findOne({ _id: vendorId, role }).select('name role status kycDocument walletReviewDocument');
    if (!target) throw paymentError(404, 'Identity submission not found.');
    const walletReview = target.role === 'student' && target.status === 'frozen';
    if (walletReview && req.user.role !== 'subadmin') throw paymentError(403, 'A sub-admin must review a frozen student wallet.');
    if (walletReview && (!document || document !== target.kycDocument || document !== target.walletReviewDocument)) {
      throw paymentError(409, 'Wait for the student to upload a new ID for the wallet review.');
    }

    const reason = action === 'reject'
      ? (typeof rejectionReason === 'string' && rejectionReason.trim().slice(0, 300)) ||
        'Please upload a clearer image of your identity document.'
      : '';
    const reviewed = await User.findOneAndUpdate({
      _id: target.id, role, status: target.status, kycStatus: 'pending',
      ...(walletReview ? { walletReviewDocument: document } : {}),
      kycDocument: typeof document === 'string' && document ? document : { $exists: true, $nin: ['', null] },
    }, {
      $set: {
        kycStatus: action === 'approve' ? 'approved' : 'rejected',
        kycVerifiedBy: req.user.id,
        kycReviewedAt: new Date(),
        kycRejectionReason: reason,
        ...(walletReview && action === 'approve' ? { status: 'active' } : {}),
      },
      ...(walletReview ? { $unset: { walletReviewDocument: 1 } } : {}),
    }, { new: true }).select('name role status kycStatus kycReviewedAt kycRejectionReason');

    if (!reviewed) throw paymentError(409, 'This submission changed or was already reviewed. Refresh the queue.');

    await Notification.create({
      recipient: reviewed.id,
      title: action === 'approve' ? walletReview ? 'Student wallet unlocked' : 'Identity approved' : 'Identity document needs attention',
      message: action === 'approve' ? walletReview ? 'Your new student ID was approved. Your wallet is active again.'
        : 'Your identity document was approved.' : reason,
      type: 'kyc',
    }).catch(err => console.error('Failed to notify identity review:', err.message));

    res.json({ success: true, user: reviewed });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   COMPLAINT MANAGEMENT
   ========================================================================== */

async function supportQueue(role) {
  const owners = await User.distinct('_id', { role: role === 'subadmin' ? 'student' : 'vendor' });
  return role === 'subadmin' ? { student: { $in: owners } }
    : { $or: [{ student: { $in: owners } }, { escalatedAt: { $ne: null } }] };
}

// @desc    Get all complaints
// @route   GET /api/admin/complaints
router.get('/complaints', async (req, res) => {
  try {
    const { status } = req.query;
    const query = await supportQueue(req.user.role);
    if (status === 'unresolved') query.status = { $in: ['open', 'in-progress'] };
    else if (['open', 'in-progress', 'resolved'].includes(status)) query.status = status;

    const complaints = await Complaint.find(query).select('+escalationReason +escalatedBy')
      .populate('escalatedBy', 'name')
      .populate('student', 'name email role profileImage')
      .populate('resolvedBy', 'name email role')
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, count: complaints.length, complaints });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve complaints' });
  }
});

router.post('/complaints/:id/escalate', authorize('subadmin'), async (req, res, next) => {
  try {
    if (!validId(req.params.id)) throw paymentError(404, 'Ticket not found.');
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (!reason || reason.length > 1000) throw paymentError(400, 'Enter an escalation reason of up to 1,000 characters.');
    const ticket = await Complaint.findById(req.params.id).select('student').populate('student', 'role');
    if (ticket?.student?.role !== 'student') throw paymentError(404, 'Student ticket not found.');

    const updated = await Complaint.findOneAndUpdate(
      { _id: ticket.id, status: { $ne: 'resolved' }, escalatedAt: null },
      { $set: { status: 'in-progress', escalatedAt: new Date(), escalatedBy: req.user.id, escalationReason: reason } },
      { new: true }
    );
    if (!updated) throw paymentError(409, 'This ticket has already been escalated or resolved.');

    try {
      const admins = await User.distinct('_id', { role: 'admin', status: 'active' });
      await Notification.insertMany([
        ...admins.map(recipient => ({ recipient, title: 'Student support ticket escalated',
          message: `“${updated.title}” needs an admin reply.`, type: 'complaint' })),
        { recipient: ticket.student.id, title: 'Support ticket escalated',
          message: `“${updated.title}” was sent to an admin for review.`, type: 'complaint' },
      ]);
    } catch (err) {
      console.error('Failed to notify support escalation:', err.message);
    }
    res.json({ success: true, complaint: updated });
  } catch (err) {
    next(err);
  }
});

// @desc    Respond to/resolve student complaint
// @route   POST /api/admin/complaints/:id/resolve
router.post('/complaints/:id/resolve', async (req, res, next) => {
  try {
    const response = typeof req.body.response === 'string' ? req.body.response.trim() : '';
    if (!validId(req.params.id)) throw paymentError(404, 'Ticket not found.');
    if (!response || response.length > 2000) throw paymentError(400, 'Enter a response of up to 2,000 characters.');

    const target = await Complaint.findById(req.params.id).select('student escalatedAt').populate('student', 'role');
    if (!target?.student || (req.user.role === 'subadmin' && target.student.role !== 'student')) {
      throw paymentError(404, 'Ticket not found.');
    }
    const studentTicket = target.student.role === 'student';
    const isSubadmin = req.user.role === 'subadmin';
    if (studentTicket && isSubadmin === Boolean(target.escalatedAt)) {
      throw paymentError(403, isSubadmin ? 'This ticket is awaiting an admin reply.' : 'A sub-admin must escalate this student ticket first.');
    }
    const complaint = await Complaint.findOneAndUpdate(
      { _id: target.id, status: { $ne: 'resolved' }, ...(studentTicket ? { escalatedAt: isSubadmin ? null : { $ne: null } } : {}) },
      { $set: { response, status: 'resolved', resolvedBy: req.user.id } },
      { new: true }
    );
    if (!complaint) throw paymentError(409, 'The ticket changed or was already resolved. Refresh the queue.');

    await Notification.create({
      recipient: complaint.student,
      title: 'Support ticket resolved',
      message: `Your ticket "${complaint.title}" has a reply in Support.`,
      type: 'complaint',
    }).catch(err => console.error('Failed to notify ticket resolution:', err.message));

    res.json({ success: true, complaint });
  } catch (err) {
    next(err);
  }
});

/* ==========================================================================
   ANALYTICS & SYSTEM MONITORING
   ========================================================================== */

// @desc    Get system-wide analytics data
// @route   GET /api/admin/analytics
router.get('/analytics', async (req, res) => {
  try {
    const isSubadmin = req.user.role === 'subadmin';

    // 1. User metrics
    const studentIds = isSubadmin ? await User.find({ role: 'student' }).distinct('_id') : [];
    const studentCount = isSubadmin ? studentIds.length : await User.countDocuments({ role: 'student' });
    const vendorCount = isSubadmin ? 0 : await User.countDocuments({ role: 'vendor' });
    const subadminCount = isSubadmin ? 0 : await User.countDocuments({ role: 'subadmin' });

    // 2. Build txnQuery for transaction stats
    let txnQuery = { status: 'success' };
    if (isSubadmin) {
      // Limit to transactions where a student is involved
      txnQuery.$or = [{ sender: { $in: studentIds } }, { receiver: { $in: studentIds } }];
    }

    // 3. Transaction metrics
    const transactionCount = await Transaction.countDocuments(txnQuery);
    
    // Aggregation query matches
    const volumeMatch = { status: 'success', type: { $in: ['pay', 'send'] } };
    if (isSubadmin) {
      volumeMatch.$or = [{ sender: { $in: studentIds } }, { receiver: { $in: studentIds } }];
    }

    const totalVolumeResult = await Transaction.aggregate([
      { $match: volumeMatch },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);
    const totalVolume = totalVolumeResult[0]?.total || 0;

    // 4. Transactions distribution by type
    const distributionMatch = isSubadmin ? txnQuery : {};
    const txnDistribution = await Transaction.aggregate([
      ...(isSubadmin ? [{ $match: distributionMatch }] : []),
      { $group: { _id: '$type', count: { $sum: 1 }, volume: { $sum: '$amount' } } },
    ]);

    // 5. Pending items counts
    const pendingKycCount = await User.countDocuments({
      role: 'student', kycStatus: 'pending', kycDocument: { $exists: true, $nin: ['', null] },
    });

    const activeComplaintsCountQuery = { ...await supportQueue(req.user.role), status: { $in: ['open', 'in-progress'] } };
    if (isSubadmin) activeComplaintsCountQuery.escalatedAt = null;
    const activeComplaintsCount = await Complaint.countDocuments(activeComplaintsCountQuery);

    // 6. Build recent transactions list
    const recentTransactions = await Transaction.find(isSubadmin ? txnQuery : {})
      .populate('sender', 'name email role')
      .populate('receiver', 'name email role')
      .sort({ createdAt: -1 })
      .limit(5);

    // Fetch central institute balance
    const { getInstituteFund } = require('../utils/fund');
    const fund = await getInstituteFund();
    const instituteBalance = fund.balance;

    res.status(200).json({
      success: true,
      analytics: {
        instituteBalance,
        users: {
          students: studentCount,
          vendors: vendorCount,
          subadmins: subadminCount,
          total: studentCount + vendorCount + subadminCount + 1, // +1 for main admin
        },
        financials: {
          totalVolume,
          transactionCount,
          distribution: txnDistribution,
        },
        pendingTasks: {
          kyc: pendingKycCount,
          complaints: activeComplaintsCount,
        },
        recentTransactions,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve analytics data' });
  }
});

// @desc    Allocate / Add funds to a student wallet (DISABLED)
// @route   POST /api/admin/allocate-funds
router.post('/allocate-funds', async (req, res) => {
  return res.status(400).json({ success: false, error: 'Individual student fund allocations are disabled. Students draw directly from the central Institute Balance instead.' });
});

// @desc    Get all pending vendor redeem requests
// @route   GET /api/admin/redeem-requests
router.get('/redeem-requests', async (req, res) => {
  try {
    if (req.user.role === 'subadmin') {
      return res.status(403).json({ success: false, error: 'Sub-admins are not authorized to view or manage redeem requests' });
    }

    const requests = await Transaction.find({ type: 'redeem', status: { $in: ['pending', 'approved'] } })
      .select('+payoutBank')
      .populate('sender', 'name email role bankDetails')
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, count: requests.length, requests });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve redeem requests' });
  }
});

// @desc    Approve / Reject vendor redeem request
// @route   POST /api/admin/redeem-approve
router.post('/redeem-approve', async (req, res, next) => {
  try {
    if (req.user.role !== 'admin') throw paymentError(403, 'Only administrators can manage payouts.');
    const { transactionId, action } = req.body;
    if (!validId(transactionId) || !['approve', 'reject', 'settle'].includes(action)) {
      throw paymentError(400, 'Select a payout and an action.');
    }
    const reference = typeof req.body.transferReference === 'string' ? req.body.transferReference.trim() : '';
    if (action === 'settle' && !/^[a-zA-Z0-9][a-zA-Z0-9 /-]{3,79}$/.test(reference)) {
      throw paymentError(400, 'Enter a valid bank transfer reference.');
    }

    const status = { approve: 'approved', reject: 'failed', settle: 'success' }[action];
    const transaction = await mongoose.connection.transaction(async session => {
      const updated = await Transaction.findOneAndUpdate(
        { _id: transactionId, type: 'redeem', status: action === 'settle' ? 'approved' : 'pending' },
        { $set: { status, ...(action === 'settle' && { transferReference: reference }) } },
        { new: true, session }
      );
      if (!updated) throw paymentError(409, 'The payout status has changed. Refresh the queue.');
      if (action === 'reject') {
        const ledger = await User.updateOne(
          { _id: updated.sender, role: 'vendor' }, adjustBalance({ walletBalance: updated.amount }), { session }
        );
        if (!ledger.matchedCount) throw paymentError(409, 'Could not return this payout to the vendor wallet.');
      }
      return updated;
    });

    const amount = `₹${transaction.amount.toFixed(2)}`;
    const labels = {
      approve: ['Payout approved', `Your ${amount} payout was approved and is awaiting a bank transfer.`],
      reject: ['Payout declined', `${amount} was returned to your available balance.`],
      settle: ['Payout settled', `The administrator recorded your ${amount} bank transfer. Reference ${reference}.`],
    };
    await Notification.create({
      recipient: transaction.sender, title: labels[action][0], message: labels[action][1], type: 'transaction',
    }).catch(err => console.error('Could not notify vendor of payout update:', err.message));
    res.json({ success: true, transaction });
  } catch (err) {
    next(err);
  }
});

// @desc    Add institute balance to student (DISABLED)
// @route   POST /api/admin/add-balance
router.post('/add-balance', async (req, res) => {
  return res.status(400).json({ success: false, error: 'Direct student balance additions are disabled. Use the Central Institute Fund loading panel instead.' });
});

// @desc    Add central funds to Institute Balance (Admin only)
// @route   POST /api/admin/add-institute-funds
router.post('/add-institute-funds', authorize('admin'), async (req, res, next) => {
  try {
    const { amount, description, requestId } = req.body;
    const paise = toPaise(amount);
    if (!paise) throw paymentError(400, 'Enter a positive amount with up to two decimal places.');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId))) {
      throw paymentError(400, 'Invalid treasury request ID.');
    }
    const rupees = paise / 100;
    const { getInstituteFund } = require('../utils/fund');
    const InstituteFund = require('../models/InstituteFund');
    const fund = await getInstituteFund();

    const result = await mongoose.connection.transaction(async session => {
      if (requestId) {
        const existing = await Transaction.findOne({ sender: req.user.id, requestId }).session(session);
        if (existing) {
          if (existing.type !== 'add_institute_funds' || existing.amount !== rupees) {
            throw paymentError(409, 'This treasury request ID is already in use.');
          }
          const balance = await InstituteFund.findById(fund.id).select('balance').session(session);
          return { balance: balance.balance, transaction: existing };
        }
      }
      const updated = await InstituteFund.findByIdAndUpdate(
        fund.id, adjustBalance({ balance: rupees }), { new: true, session }
      );
      if (!updated) throw paymentError(409, 'Institute fund is unavailable.');
      const transaction = new Transaction({
        sender: req.user.id, amount: rupees, type: 'add_institute_funds',
        requestId,
        description: (typeof description === 'string' && description.trim().slice(0, 250)) || 'Add Institute Funds',
      });
      await transaction.save({ session });
      return { balance: updated.balance, transaction };
    });

    res.json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

// @desc    Get Institute Funds Addition History (Admin/Sub-admin)
// @route   GET /api/admin/institute-funds/history
router.get('/institute-funds/history', async (req, res) => {
  try {
    const { search } = req.query;
    let history = await Transaction.find({ type: 'add_institute_funds' })
      .populate('sender', 'name email')
      .sort({ createdAt: -1 });

    if (search) {
      const searchLower = search.toLowerCase();
      history = history.filter((item) => {
        const descMatch = item.description && item.description.toLowerCase().includes(searchLower);
        const idMatch = item.transaction_id && item.transaction_id.toLowerCase().includes(searchLower);
        const nameMatch = item.sender && item.sender.name && item.sender.name.toLowerCase().includes(searchLower);
        const emailMatch = item.sender && item.sender.email && item.sender.email.toLowerCase().includes(searchLower);
        
        // Date match (Locale specific string searches)
        const dateObj = new Date(item.createdAt);
        const dateMatch = dateObj.toLocaleDateString('en-IN').toLowerCase().includes(searchLower) ||
                          dateObj.toLocaleString('en-IN').toLowerCase().includes(searchLower);

        return descMatch || idMatch || nameMatch || emailMatch || dateMatch;
      });
    }

    res.status(200).json({
      success: true,
      history,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve funds history' });
  }
});

// @desc    Broadcast a notification to users
// @route   POST /api/admin/broadcast-notification
router.post('/broadcast-notification', async (req, res) => {
  try {
    const { targetGroup, targetEmail, type } = req.body;
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
    const isSubadmin = req.user.role === 'subadmin';
    if (isSubadmin && !['students', 'specific'].includes(targetGroup)) {
      return res.status(403).json({ success: false, error: 'Sub-admins can only notify students.' });
    }

    if (!title || !message || title.length > 120 || message.length > 1000) {
      return res.status(400).json({ success: false, error: 'Use a title of up to 120 characters and a message of up to 1,000 characters.' });
    }

    let recipients = [];
    if (targetGroup === 'all') {
      recipients = await User.find({ role: { $in: ['student', 'vendor', 'subadmin'] } }).select('_id');
    } else if (targetGroup === 'students') {
      recipients = await User.find({ role: 'student' }).select('_id');
    } else if (targetGroup === 'vendors') {
      recipients = await User.find({ role: 'vendor' }).select('_id');
    } else if (targetGroup === 'subadmins') {
      recipients = await User.find({ role: 'subadmin' }).select('_id');
    } else if (targetGroup === 'specific') {
      if (typeof targetEmail !== 'string' || !targetEmail.trim()) {
        return res.status(400).json({ success: false, error: 'Enter a recipient email.' });
      }
      const user = await User.findOne({ email: targetEmail.trim(), ...(isSubadmin && { role: 'student' }) });
      if (!user) {
        return res.status(404).json({ success: false, error: `User with email ${targetEmail} not found` });
      }
      if (user.role === 'admin') {
        return res.status(400).json({ success: false, error: 'Super Admin accounts cannot receive notifications.' });
      }
      recipients = [user];
    } else {
      return res.status(400).json({ success: false, error: 'Invalid target group' });
    }

    const notificationsToCreate = recipients.map((r) => ({
      recipient: r._id,
      title,
      message,
      type: type || 'system',
    }));

    await Notification.insertMany(notificationsToCreate);

    res.status(200).json({
      success: true,
      message: `Broadcast sent successfully to ${recipients.length} user(s).`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to send broadcast. Server error.' });
  }
});

// @desc    Delete a subadmin account
// @route   DELETE /api/admin/subadmins/:id
router.delete('/subadmins/:id', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Only Super Admin can delete sub-admins' });
    }

    const subadmin = await User.findOne({ _id: req.params.id, role: 'subadmin' });
    if (!subadmin) {
      return res.status(404).json({ success: false, error: 'Sub-admin not found' });
    }

    await User.findByIdAndDelete(req.params.id);

    // Delete subadmin notifications
    await Notification.deleteMany({ recipient: req.params.id });

    res.status(200).json({
      success: true,
      message: `Sub-admin account ${subadmin.email} deleted successfully.`,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to delete sub-admin. Server error.' });
  }
});

// @desc    Get system-wide notification log
// @route   GET /api/admin/notifications
router.get('/notifications', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Access denied. Super Admin role required.' });
    }
    const { search } = req.query;
    let query = {};

    if (search) {
      // Find users matching search to filter by recipient
      const matchingUsers = await User.find({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { email: { $regex: search, $options: 'i' } }
        ]
      }).select('_id');
      const userIds = matchingUsers.map(u => u._id);

      query.$or = [
        { title: { $regex: search, $options: 'i' } },
        { message: { $regex: search, $options: 'i' } },
        { recipient: { $in: userIds } }
      ];
    }

    // Sub-admins are restricted to student recipient notifications only
    if (req.user.role === 'subadmin') {
      const studentUsers = await User.find({ role: 'student' }).select('_id');
      const studentIds = studentUsers.map(u => u._id);
      if (query.$or) {
        query = {
          $and: [
            { $or: query.$or },
            { recipient: { $in: studentIds } }
          ]
        };
      } else {
        query.recipient = { $in: studentIds };
      }
    }

    const notifications = await Notification.find(query)
      .populate('recipient', 'name email role profileImage')
      .sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      count: notifications.length,
      notifications
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve notification logs' });
  }
});

module.exports = router;
