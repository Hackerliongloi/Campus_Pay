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
const { protect, staffRoles, staffWebRequired } = require('../middleware/auth');
const { Fido2Lib } = require('fido2-lib');

// Initialize FIDO2/WebAuthn library
const f2l = new Fido2Lib({
  timeout: 60000,
  rpId: process.env.RP_ID || 'localhost',
  rpName: process.env.RP_NAME || 'CAMPUS-PAY-App',
  challengeSize: 32,
  cryptoParams: [-7, -257], // ES256, RS256
});

// Helper: Generate Session JWT Token
const generateToken = (user, method) => {
  return jwt.sign({ id: user._id, version: user.sessionVersion, method }, process.env.JWT_SECRET || 'campus_pay_local_secret_key_123456789', {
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
    hasWebAuthn: user.webauthnCredentials ? user.webauthnCredentials.length > 0 : false,
  };
};


router.use('/fingerprint', require('./fingerprint')(generateToken, formatUserResponse));

const signupUploads = upload.fields([
  { name: 'profileImage', maxCount: 1 },
  { name: 'kycDocument', maxCount: 1 },
]);

const uploadUrl = (file) => !file ? '' : file.path?.startsWith('http') ? file.path : `/uploads/${file.filename}`;
const textField = (value) => typeof value === 'string' ? value.trim() : '';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const duplicateEmail = { success: false, code: 'EMAIL_IN_USE', error: 'This email already has an account. Please sign in.' };
const emailExists = (email) => User.exists({ email }).collation({ locale: 'en', strength: 2 });

router.post('/signup/check-email', async (req, res, next) => {
  const email = textField(req.body.email).toLowerCase();
  if (!emailPattern.test(email) || email.length > 254) {
    return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
  }

  try {
    if (await emailExists(email)) return res.status(409).json(duplicateEmail);
    res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.post('/signup', signupUploads, async (req, res, next) => {
  try {
    const name = textField(req.body.name);
    const email = textField(req.body.email).toLowerCase();
    const { role, password, mpin } = req.body;
    const kycDocument = uploadUrl(req.files?.kycDocument?.[0]);

    if (!['student', 'vendor'].includes(role)) {
      return res.status(400).json({ success: false, error: 'Choose a student or vendor account.' });
    }
    if (!name || !emailPattern.test(email) || email.length > 254) {
      return res.status(400).json({ success: false, error: 'Enter your name and a valid email address.' });
    }
    if (typeof password !== 'string' || password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Use a password with at least 8 characters and at most 72 bytes.' });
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

    const user = await User.create({
      name, email, role, password, mpin, bankDetails, kycDocument, kycStatus: 'pending', kycSubmittedAt: new Date(),
      profileImage: uploadUrl(req.files?.profileImage?.[0]),
    });

    await notifyKycReviewers(user);

    res.status(201).json({ success: true, token: generateToken(user, 'password'), user: await formatUserResponse(user) });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json(duplicateEmail);
    }
    next(err);
  }
});

// @desc    Password Login
// @route   POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const email = textField(req.body.email);
    const { password } = req.body;

    if (!email || typeof password !== 'string' || !password) {
      return res.status(400).json({ success: false, error: 'Please provide email and password' });
    }

    const user = await User.findOne({ email }).select('+password') ||
      await User.findOne({ email: email.toLowerCase() }).select('+password');
    if (!user) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ success: false, error: 'Your account has been suspended by an Admin.' });
    }

    const isMatch = await user.matchPassword(password);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (staffRoles.includes(user.role)) return res.status(403).json(staffWebRequired);
    const token = generateToken(user, 'password');

    res.status(200).json({
      success: true,
      token,
      user: await formatUserResponse(user),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Login failed. Server error.' });
  }
});

// @desc    Generate WebAuthn Registration Options
// @route   POST /api/auth/webauthn/register-options
router.post('/webauthn/register-options', protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Generate FIDO2 Attestation Options
    const challenge = crypto.randomBytes(32).toString('base64url');
    user.currentChallenge = challenge;
    await user.save();

    // Map existing credentials to prevent duplicate registrations
    const excludeCredentials = user.webauthnCredentials.map((cred) => ({
      id: cred.credentialId,
      type: 'public-key',
    }));

    const options = {
      challenge,
      rp: {
        name: process.env.RP_NAME || 'CAMPUS-PAY-App',
        id: process.env.RP_ID || 'localhost',
      },
      user: {
        id: user._id.toString(),
        name: user.email,
        displayName: user.name,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },   // ES256
        { type: 'public-key', alg: -257 }, // RS256
      ],
      timeout: 60000,
      excludeCredentials,
      authenticatorSelection: {
        authenticatorAttachment: 'platform', // Enforce on-device (TouchID/FaceID/WindowsHello)
        userVerification: 'required',
        residentKey: 'required',
      },
      attestation: 'none',
    };

    res.json(options);
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'WebAuthn Options generation failed' });
  }
});

// @desc    Verify WebAuthn Registration Credential
// @route   POST /api/auth/webauthn/register-verify
router.post('/webauthn/register-verify', protect, async (req, res) => {
  try {
    const { credentialResponse } = req.body;
    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Check if challenge exists
    if (staffRoles.includes(user.role)) return res.status(403).json(staffWebRequired);

    if (!user.currentChallenge) {
      return res.status(400).json({ success: false, error: 'WebAuthn registration was not initiated' });
    }

    // In production, we verify using the fido2-lib
    try {
      const parsedCred = {
        id: credentialResponse.id,
        rawId: credentialResponse.rawId,
        type: credentialResponse.type,
        response: credentialResponse.response,
      };

      // FIDO2 Library attestation result parser
      const attestationResult = await f2l.attestationResult(parsedCred, {
        challenge: user.currentChallenge,
        origin: process.env.ORIGIN || 'http://localhost:5173',
        factor: 'either',
      });

      // Save credentials details in user record
      const clientData = attestationResult.clientData;
      const authnrData = attestationResult.authnrData;

      const publicKeyPem = authnrData.get('credentialPublicKeyPem');
      const counter = authnrData.get('counter') || 0;

      user.webauthnCredentials.push({
        credentialId: credentialResponse.id,
        publicKey: Buffer.from(publicKeyPem).toString('base64'),
        prevCounter: counter,
        transports: credentialResponse.response.transports || [],
      });

      user.currentChallenge = undefined;
      await user.save();

      res.status(200).json({ success: true, message: 'Biometric Authenticator registered successfully!' });
    } catch (verifyError) {
      console.warn('Real WebAuthn failed, fallback or error output:', verifyError);
      res.status(400).json({ success: false, error: `Authentication validation failed: ${verifyError.message}` });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'WebAuthn verification failed' });
  }
});

// @desc    Generate WebAuthn Login Options
// @route   POST /api/auth/webauthn/login-options
router.post('/webauthn/login-options', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, error: 'Please provide email' });
    }

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (staffRoles.includes(user.role)) return res.status(403).json(staffWebRequired);

    if (user.webauthnCredentials.length === 0) {
      return res.status(400).json({ success: false, error: 'No biometric credentials registered for this account' });
    }

    // Generate FIDO2 Assertion Options
    const challenge = crypto.randomBytes(32).toString('base64url');
    user.currentChallenge = challenge;
    await user.save();

    const allowCredentials = user.webauthnCredentials.map((cred) => ({
      id: cred.credentialId,
      type: 'public-key',
      transports: cred.transports,
    }));

    const options = {
      challenge,
      timeout: 60000,
      rpId: process.env.RP_ID || 'localhost',
      allowCredentials,
      userVerification: 'required',
    };

    res.json(options);
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Biometric login init options failed' });
  }
});

// @desc    Verify WebAuthn Login Assertion
// @route   POST /api/auth/webauthn/login-verify
router.post('/webauthn/login-verify', async (req, res) => {
  try {
    const { email, credentialResponse } = req.body;

    const user = await User.findOne({ email }).select('+password');
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (!user.currentChallenge) {
      return res.status(400).json({ success: false, error: 'Biometric login was not initiated' });
    }

    // Verify via Fido2
    const credentialId = credentialResponse.id;
    const userCredential = user.webauthnCredentials.find(
      (cred) => cred.credentialId === credentialId
    );

    if (!userCredential) {
      return res.status(400).json({ success: false, error: 'Credential not recognized for this account' });
    }

    try {
      const publicKeyPem = Buffer.from(userCredential.publicKey, 'base64').toString('ascii');

      const assertionResult = await f2l.assertionResult(credentialResponse, {
        challenge: user.currentChallenge,
        origin: process.env.ORIGIN || 'http://localhost:5173',
        factor: 'either',
        publicKey: publicKeyPem,
        prevCounter: userCredential.prevCounter || 0,
        userHandle: user._id.toString(),
      });

      // Update counter
      const counter = assertionResult.authnrData.get('counter') || 0;
      userCredential.prevCounter = counter;
      user.currentChallenge = undefined;
      await user.save();

      const token = generateToken(user);

      res.status(200).json({
        success: true,
        token,
        user: await formatUserResponse(user),
      });
    } catch (verifyError) {
      console.warn('Fido2 verification assertion failed:', verifyError);
      res.status(400).json({ success: false, error: 'Invalid biometric authentication match' });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Biometric authentication validation failed' });
  }
});

// @desc    Get Current User Details
// @route   GET /api/auth/me
router.get('/me', protect, async (req, res) => {
  res.set('Cache-Control', 'no-store');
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
      { email, $or: [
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
    const lookup = { 'passwordReset.digest': digest };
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
    const { name } = req.body;
    const updateData = {};

    if (name) {
      if (name.trim().length < 2) {
        return res.status(400).json({ success: false, error: 'Name must be at least 2 characters long' });
      }
      updateData.name = name.trim();
    }

    if (req.file) {
      const fileUrl = req.file.path && req.file.path.startsWith('http') ? req.file.path : `/uploads/${req.file.filename}`;
      updateData.profileImage = fileUrl;
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, error: 'Please provide name or profile image to update' });
    }

    const user = await mongoose.connection.transaction(async session => {
      const updated = await User.findByIdAndUpdate(req.user.id, { $set: updateData }, { new: true, session });
      if (!updated) return null;
      await recordAccountEvent({
        account: updated.id, actor: req.user.id,
        action: updateData.name && updateData.profileImage ? 'Name and profile photo updated'
          : updateData.profileImage ? 'Profile photo updated' : 'Account name updated',
      }, session);
      return updated;
    });
    if (!user) return res.status(404).json({ success: false, error: 'User not found.' });

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully!',
      user: await formatUserResponse(user),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to update profile. Server error.' });
  }
});

module.exports = router;
