const express = require('express');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { rateLimit } = require('express-rate-limit');
const { createHash, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { paymentError } = require('../utils/payment');
const { protect, authorize } = require('../middleware/auth');
const { recordAccountEvent } = require('../utils/accountAudit');
const Notification = require('../models/Notification');
const googleConfig = require('../config/googleAuth');
const GoogleSignIn = require('../models/GoogleSignIn');
const User = require('../models/User');

const callback = 'com.karthik8897.campuspay.auth://google';
const random = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('base64url');
const isCode = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const mobileRoles = ['student', 'vendor'];
const notReady = 'Google sign-in is not configured yet. Please try again later.';
const expired = 'This Google sign-in has expired. Start again in Campus Pay.';
const overlap = 'This email is already associated with another Campus Pay account. Contact Campus Pay support.';
const signupAudience = 'campus-pay-google-signup';
const google = new OAuth2Client();

function verifyGrant(token) {
  try {
    const identity = jwt.verify(token, process.env.JWT_SECRET, {
      audience: signupAudience, algorithms: ['HS256'],
    });
    if (typeof identity.sub !== 'string' || typeof identity.email !== 'string') throw new Error();
    return identity;
  } catch {
    throw paymentError(401, expired);
  }
}

function signupGrant(identity) {
  return jwt.sign({ email: identity.email }, process.env.JWT_SECRET, {
    audience: signupAudience, subject: identity.subject, expiresIn: '20m', algorithm: 'HS256',
  });
}

function returnToApp(res, state, params) {
  const url = new URL(callback);
  url.search = new URLSearchParams({ state, ...params }).toString();
  res.set('Referrer-Policy', 'no-referrer').location(url.href).status(303).end();
}

module.exports = function googleAuthRouter(generateToken, formatUserResponse) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const attempts = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 200, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { success: false, error: 'Too many sign-in attempts. Try again in a few minutes.' },
  });
  const active = (_req, _res, next) => googleConfig() ? next() : next(paymentError(503, notReady));
  const mobileAccount = authorize(...mobileRoles);

  const sessionFor = async user => {
    if (!user || !mobileRoles.includes(user.role)) {
      throw paymentError(403, 'Use the staff website to sign in with a staff account.');
    }
    if (user.status === 'suspended') throw paymentError(403, 'Your account has been suspended by an admin.');
    return { success: true, token: generateToken(user), user: await formatUserResponse(user) };
  };

  async function startFlow(req, res, next) {
    try {
      const { clientId, redirectUri } = googleConfig();
      const state = random(), appSecret = random(), nonce = random(), googleVerifier = random();
      const recovery = req.path === '/mpin/start';
      if (recovery && !req.user.googleSubject) throw paymentError(409, 'Sign in with Google before resetting your MPIN.');
      await GoogleSignIn.create({ _id: state, appSecretHash: digest(appSecret), nonce, googleVerifier,
        status: 'pending', expiresAt: new Date(Date.now() + (recovery ? 5 : 10) * 60_000),
        ...(recovery ? { mpinAccount: req.user._id, mpinSessionVersion: req.user.sessionVersion } : {}),
      });
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
        scope: recovery ? 'openid email' : 'openid email profile',
        state, nonce, code_challenge: digest(googleVerifier), code_challenge_method: 'S256', prompt: 'select_account',
      }).toString();
      res.json({ success: true, authorizationUrl: url.href, state, appSecret });
    } catch (err) {
      next(err);
    }
  }
  router.post('/start', active, attempts, startFlow);
  router.post('/mpin/start', active, attempts, protect, mobileAccount, startFlow);

  router.get('/callback', async (req, res, next) => {
    const config = googleConfig();
    const { state, code, error } = req.query;
    if (!config || !isCode(state)) return res.status(400).type('text').send(expired);
    try {
      const flow = await GoogleSignIn.findOneAndUpdate(
        { _id: state, status: 'pending', expiresAt: { $gt: new Date() } },
        { $set: { status: 'processing' }, $unset: { googleVerifier: 1, nonce: 1 } },
        { new: false }
      );
      if (!flow) return returnToApp(res, state, { error: 'expired' });
      if (error || typeof code !== 'string' || code.length > 4096 || !code) {
        return returnToApp(res, state, { error: error === 'access_denied' ? 'canceled' : 'failed' });
      }
      let profile;
      try {
        const response = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST', signal: AbortSignal.timeout(12000),
          body: new URLSearchParams({
            code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri,
            grant_type: 'authorization_code', code_verifier: flow.googleVerifier,
          }),
        });
        if (!response.ok) return returnToApp(res, state, { error: 'failed' });
        const { id_token } = await response.json();
        if (typeof id_token !== 'string') return returnToApp(res, state, { error: 'failed' });
        profile = (await google.verifyIdToken({ idToken: id_token, audience: config.clientId })).getPayload();
      } catch {
        return returnToApp(res, state, { error: 'failed' });
      }
      const email = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : '';
      if (typeof profile?.sub !== 'string' || profile.sub.length > 255 || !profile.sub ||
          profile.nonce !== flow.nonce || profile.email_verified !== true || email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return returnToApp(res, state, { error: 'failed' });
      }
      if (flow.mpinAccount && !await User.exists({
        _id: flow.mpinAccount, googleSubject: profile.sub,
        sessionVersion: flow.mpinSessionVersion, status: { $ne: 'suspended' },
      })) {
        return returnToApp(res, state, { error: 'wrong_account' });
      }
      const receipt = random();
      const ready = await GoogleSignIn.updateOne({ _id: state, status: 'processing', expiresAt: { $gt: new Date() } }, {
        $set: { status: 'ready', receiptHash: digest(receipt), identity: {
          subject: profile.sub, email, name: typeof profile.name === 'string' ? profile.name.slice(0, 100) : '',
        } },
      });
      if (!ready.modifiedCount) return returnToApp(res, state, { error: 'expired' });
      return returnToApp(res, state, { code: receipt });
    } catch (err) {
      next(err);
    }
  });

  router.post('/exchange', active, attempts, async (req, res, next) => {
    const { state, code, appSecret } = req.body ?? {};
    if (![state, code, appSecret].every(isCode)) return next(paymentError(400, expired));
    try {
      const flow = await GoogleSignIn.findOneAndDelete({ _id: state, receiptHash: digest(code), appSecretHash: digest(appSecret),
        status: 'ready', expiresAt: { $gt: new Date() }, mpinAccount: { $exists: false } });
      if (!flow) throw paymentError(401, expired);
      const { identity } = flow;
      const linked = await User.findOne({ googleSubject: identity.subject });
      if (linked) return res.json(await sessionFor(linked));
      const existing = await User.findOne({ email: identity.email }).collation({ locale: 'en', strength: 2 });
      if (existing && !mobileRoles.includes(existing.role)) return res.json(await sessionFor(existing));
      if (existing) throw paymentError(409, overlap);
      res.json({ success: true, onboardingToken: signupGrant(identity), email: identity.email, name: identity.name });
    } catch (err) {
      next(err);
    }
  });

  router.post('/mpin/reset', active, attempts, protect, mobileAccount, async (req, res, next) => {
    const { state, code, appSecret, mpin } = req.body ?? {};
    if (typeof mpin !== 'string' || !/^\d{4}$/.test(mpin)) {
      return next(paymentError(400, 'Enter a four-digit MPIN.'));
    }
    if (![state, code, appSecret].every(isCode)) {
      return next(paymentError(409, 'Verify your Google account again to reset your MPIN.'));
    }
    try {
      const proof = {
        _id: state, receiptHash: digest(code), appSecretHash: digest(appSecret),
        status: 'ready', mpinAccount: req.user._id, mpinSessionVersion: req.user.sessionVersion,
      };
      const availableProof = await GoogleSignIn.findOne({ ...proof, expiresAt: { $gt: new Date() } })
        .select('identity.subject').lean();
      if (!availableProof) throw paymentError(409, 'Google verification expired or was used. Start again.');
      if (!req.user.googleSubject || availableProof.identity?.subject !== req.user.googleSubject) {
        throw paymentError(409, 'Use the Google account you signed in with.');
      }
      const hashed = await bcrypt.hash(mpin, 10);
      await mongoose.connection.transaction(async session => {
        const flow = await GoogleSignIn.findOneAndDelete({
          ...proof, expiresAt: { $gt: new Date() }, 'identity.subject': req.user.googleSubject,
        }, { session });
        if (!flow) throw paymentError(409, 'Google verification expired or was used. Start again.');
        const changed = await User.updateOne({
          _id: req.user._id, status: { $ne: 'suspended' }, sessionVersion: req.user.sessionVersion,
          googleSubject: req.user.googleSubject,
        }, { $set: { mpin: hashed } }, { session });
        if (!changed.matchedCount) throw paymentError(409, 'Your account changed. Sign in again.');
        await recordAccountEvent({ account: req.user._id, actor: req.user._id, action: 'Transaction MPIN reset' }, session);
        await Notification.create([{ recipient: req.user._id, type: 'system',
          title: 'Transaction MPIN changed', message: 'Your transaction MPIN was reset after Google verification.' }], { session });
      });
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
};

module.exports.verifyGrant = verifyGrant;
