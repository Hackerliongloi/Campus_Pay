const Notification = require('../models/Notification');
const User = require('../models/User');

async function notifyKycReviewers(user) {
  try {
    const walletReview = user.role === 'student' && user.status === 'frozen';
    const roles = walletReview ? ['subadmin'] : user.role === 'student' ? ['admin', 'subadmin'] : ['admin'];
    const reviewers = await User.find({ role: { $in: roles }, status: 'active' }).select('_id').lean();
    if (!reviewers.length) return;
    await Notification.insertMany(reviewers.map(reviewer => ({
      recipient: reviewer._id,
      title: walletReview ? 'Frozen wallet ready for review' : 'Identity document ready for review',
      message: `${user.name} submitted an identity document for review.`,
      type: 'kyc',
    })));
  } catch (err) {
    console.error('Could not notify KYC reviewers:', err.message);
  }
}

module.exports = { notifyKycReviewers };
