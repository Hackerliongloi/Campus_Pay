const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { recordAccountEvent } = require('../utils/accountAudit');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { notifyKycReviewers } = require('../utils/kyc');
const sendEmail = require('../utils/email');
const upload = require('../middleware/upload');
const { protect, staffRoles } = require('../middleware/auth');
const googleConfig = require('../config/googleAuth');
const googleAuthRouter = require('./googleAuth');
const { accountRoles, accountUsername, customUsernamePattern, normalizeUsername, usernameHelp } = require('../utils/username');

// Helper: Generate Session JWT Token
const generateToken = user => {
  return jwt.sign({ id: user._id, version: user.sessionVersion, method: 'google' }, process.env.JWT_SECRET || 'campus_pay_local_secret_key_123456789', {
    expiresIn: process.env.JWT_EXPIRE || '7d',
  });
};

// Helper: Format User Response (overwrites walletBalance for students with central institute balance)
const formatUserResponse = async (user) => {
  let walletBalance = user.walletBalance;
  if (user.role === 'student') {
    const { getInstituteFund } = require('../utils/fund');
    const fund = await getInstituteFund();
    walletBalance = fund.balance;
  }
  return {
    id: user._id,
    name: user.name,
    username: accountUsername(user),
    canChooseUsername: accountRoles.includes(user.role) ? !user.username : undefined,
    email: user.email,
    role: user.role,
    profileImage: user.profileImage,
    kycStatus: user.kycStatus,
    kycDocument: user.kycDocument,
    kycSubmittedAt: user.kycSubmittedAt,
    kycReviewedAt: user.kycReviewedAt,
    kycRejectionReason: user.kycRejectionReason,
    walletReviewSubmitted: Boolean(user.walletReviewDocument),
    bankDetails: user.bankDetails,
    walletBalance,
    totalEarnings: user.totalEarnings,
    status: user.status,
  };
};


router.use('/google', googleAuthRouter(generateToken, formatUserResponse));

const signupUploads = upload.fields([
  { name: 'profileImage', maxCount: 1 },
  { name: 'kycDocument', maxCount: 1 },
]);

const uploadUrl = (file) => !file ? '' : file.path?.startsWith('http') ? file.path : `/uploads/${file.filename}`;
const textField = (value) => typeof value === 'string' ? value.trim() : '';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const duplicateEmail = { success: false, code: 'EMAIL_IN_USE', error: 'This email already has an account. Please sign in.' };
const duplicateUsername = { success: false, code: 'USERNAME_IN_USE', error: 'This username is taken. Choose another one.' };
const emailExists = (email) => User.exists({ email }).collation({ locale: 'en', strength: 2 });

async function requireGoogleSignup(req, _res, next) {
  try {
    if (!googleConfig()) return next(Object.assign(new Error('Google sign-in is not configured yet.'), { statusCode: 503 }));
    req.googleIdentity = googleAuthRouter.verifyGrant(req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]);
    const { sub, email } = req.googleIdentity;
    const existing = await User.findOne({ googleSubject: sub });
    if (existing) {
      return next(Object.assign(new Error('Your Google account is already registered. Sign in again to continue.'), { statusCode: 409 }));
    }
    if (await emailExists(email)) {
      return next(Object.assign(new Error(duplicateEmail.error), { statusCode: 409 }));
    }
    next();
  } catch (err) {
    next(err);
  }
}

router.post('/google/signup', requireGoogleSignup, signupUploads, createAccount);

async function createAccount(req, res, next) {
  try {
    const identity = req.googleIdentity;
    const name = textField(req.body.name);
    const { email } = identity;
    const { role, mpin } = req.body;
    const username = normalizeUsername(req.body.username);
    const kycDocument = uploadUrl(req.files?.kycDocument?.[0]);

    if (!accountRoles.includes(role)) {
      return res.status(400).json({ success: false, error: 'Choose a student or vendor account.' });
    }
    if (req.body.username !== undefined && !customUsernamePattern.test(username)) {
      return res.status(400).json({ success: false, error: usernameHelp });
    }
    if (name.length < 2 || name.length > 100 || !emailPattern.test(email) || email.length > 254) {
      return res.status(400).json({ success: false, error: 'Enter a full name of 2 to 100 characters and a valid email address.' });
    }
    if (typeof mpin !== 'string' || !/^\d{4}$/.test(mpin)) {
      return res.status(400).json({ success: false, error: 'Set a four-digit transaction MPIN.' });
    }
    if (!kycDocument) {
      return res.status(400).json({ success: false, error: 'Upload your identity document to continue.' });
    }

    const bankDetails = role === 'vendor' ? {
      bankName: textField(req.body.bankName),
      accountNo: textField(req.body.accountNo),
      ifsc: textField(req.body.ifsc).toUpperCase(),
    } : undefined;
    if (bankDetails && Object.values(bankDetails).some(value => !value)) {
      return res.status(400).json({ success: false, error: 'Enter all bank settlement details.' });
    }

    if (await emailExists(email)) return res.status(409).json(duplicateEmail);
    if (username) await User.init();

    const user = await User.create({
      name, email, role, mpin, bankDetails, kycDocument, kycStatus: 'pending', kycSubmittedAt: new Date(),
      ...(username && { username }),
      googleSubject: identity.sub, isVerified: true,
      profileImage: uploadUrl(req.files?.profileImage?.[0]),
    });

    await notifyKycReviewers(user);

    res.status(201).json({ success: true, token: generateToken(user), user: await formatUserResponse(user) });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json(err.keyPattern?.username ? duplicateUsername : duplicateEmail);
    }
    next(err);
  }
}

// @desc    Get Current User Details
// @route   GET /api/auth/me
router.get('/me', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }
    res.status(200).json({
      success: true,
      user: await formatUserResponse(user),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to fetch user data' });
  }
});

const resetDigest = token => crypto.createHash('sha256').update(token).digest('hex');

function passwordResetUrl() {
  const configured = process.env.PUBLIC_BASE_URL ||
    (process.env.NODE_ENV !== 'production' && `http://localhost:${process.env.PORT || 5000}`);
  try {
    const base = new URL(configured);
    if (base.username || base.password) return null;
    if (base.protocol !== 'https:' && (process.env.NODE_ENV === 'production' || base.protocol !== 'http:')) return null;
    return new URL('/account/password.html', base);
  } catch {
    return null;
  }
}

// Email a reset link. Keep the response the same for registered and unknown addresses.
router.post('/forgot-password', async (req, res, next) => {
  try {
    const email = textField(req.body.email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    }
    const url = passwordResetUrl();
    if (!url) return res.status(503).json({ success: false, error: 'Password recovery is temporarily unavailable.' });

    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const digest = resetDigest(token);
    const user = await User.findOneAndUpdate(
      { email, role: { $in: staffRoles }, $or: [
        { 'passwordReset.requestedAt': { $exists: false } },
        { 'passwordReset.requestedAt': { $lte: new Date(now.getTime() - 60_000) } },
      ] },
      { $set: { passwordReset: { digest, requestedAt: now, expiresAt: new Date(now.getTime() + 30 * 60_000) } } },
      { new: true }
    ).collation({ locale: 'en', strength: 2 }).select('email');

    if (user) {
      url.hash = token;
      try {
        await sendEmail({
          to: user.email,
          subject: 'Reset your Campus Pay password',
          html: `<p><a href="${url.href}">Reset your Campus Pay password</a>. The link expires in 30 minutes.</p><p>If you did not request this, you can ignore this email.</p>`,
          text: `Reset your Campus Pay password: ${url.href} (expires in 30 minutes).`,
        });
      } catch {
        await User.updateOne({ _id: user.id, 'passwordReset.digest': digest }, { $unset: { passwordReset: '' } });
        console.error('Password reset email could not be sent.');
      }
    }

    res.json({ success: true, message: 'If an account matches that email, we’ll send a password reset link.' });
  } catch (err) {
    next(err);
  }
});

router.post('/reset-password', async (req, res, next) => {
  try {
    const { token, newPassword } = req.body;
    if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(token)) {
      return res.status(400).json({ success: false, error: 'This reset link is invalid or expired.' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Use a password with at least 8 characters and at most 72 bytes.' });
    }

    const digest = resetDigest(token);
    const lookup = { 'passwordReset.digest': digest, role: { $in: staffRoles } };
    const user = await User.exists({ ...lookup, 'passwordReset.expiresAt': { $gt: new Date() } });
    if (!user) return res.status(400).json({ success: false, error: 'This reset link is invalid or expired.' });

    const password = await bcrypt.hash(newPassword, 10);
    const result = await mongoose.connection.transaction(async session => {
      const updated = await User.updateOne(
        { ...lookup, _id: user._id, 'passwordReset.expiresAt': { $gt: new Date() } },
        { $set: { password }, $inc: { sessionVersion: 1 }, $unset: { passwordReset: '' } },
        { session }
      );
      if (updated.modifiedCount) await recordAccountEvent({ account: user._id, actor: user._id, action: 'Password reset' }, session);
      return updated;
    });
    if (!result.modifiedCount) return res.status(400).json({ success: false, error: 'This reset link is invalid or expired.' });
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

// @desc    Update Profile Details (Name and Profile Image)
// @route   PUT /api/auth/update-profile
// @access  Private
router.put('/update-profile', protect, upload.single('profileImage'), async (req, res) => {
  try {
    const { name, username: submittedUsername } = req.body;
    const updateData = {};

    if (name) {
      if (textField(name).length < 2 || textField(name).length > 100) {
        return res.status(400).json({ success: false, error: 'Enter a name of 2 to 100 characters.' });
      }
      updateData.name = name.trim();
    }

    if (submittedUsername !== undefined) {
      const username = normalizeUsername(submittedUsername);
      if (!accountRoles.includes(req.user.role)) {
        return res.status(403).json({ success: false, error: 'Only students and vendors can set a payment username.' });
      }
      if (!customUsernamePattern.test(username)) {
        return res.status(400).json({ success: false, error: usernameHelp });
      }
      await User.init();
      updateData.username = username;
    }

    if (req.file) {
      const fileUrl = req.file.path && req.file.path.startsWith('http') ? req.file.path : `/uploads/${req.file.filename}`;
      updateData.profileImage = fileUrl;
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, error: 'Provide a name, username, or profile photo to update.' });
    }

    const user = await mongoose.connection.transaction(async session => {
      const filter = { _id: req.user.id };
      if (updateData.username) filter.username = { $exists: false };
      const updated = await User.findOneAndUpdate(filter, { $set: updateData }, { new: true, session });
      if (!updated) return null;
      await recordAccountEvent({
        account: updated.id, actor: req.user.id,
        action: updateData.username ? 'Payment username updated'
          : updateData.name && updateData.profileImage ? 'Name and profile photo updated'
          : updateData.profileImage ? 'Profile photo updated' : 'Account name updated',
      }, session);
      return updated;
    });
    if (!user) {
      if (updateData.username) return res.status(409).json({ success: false, error: 'You already have a permanent payment username.' });
      return res.status(404).json({ success: false, error: 'User not found.' });
    }

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully!',
      user: await formatUserResponse(user),
    });
  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.username) return res.status(409).json(duplicateUsername);
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to update profile. Server error.' });
  }
});

module.exports = router;
