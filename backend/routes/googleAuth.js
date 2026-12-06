const express = require('express');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { rateLimit } = require('express-rate-limit');
const { createHash, randomBytes } = require('node:crypto');
const { paymentError } = require('../utils/payment');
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

function callbackPage(res, state, params, status = 200) {
  const url = new URL(callback);
  url.search = new URLSearchParams({ state, ...params }).toString();
  // Values are generated random strings or fixed error identifiers, all URL-encoded.
  res.status(status).type('html').set({
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  }).send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Campus Pay</title></head>
    <body><main><h1>Campus Pay</h1><p>${params.code ? 'Google sign-in is ready.' : 'Google sign-in could not be completed.'}</p>
    ${isCode(state) ? `<p><a href="${url.href.replaceAll('&', '&amp;')}">Return to Campus Pay</a></p>` : '<p>Return to the app and start again.</p>'}
    </main></body></html>`);
}

module.exports = function googleAuthRouter(generateToken, formatUserResponse) {
  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const attempts = rateLimit({
    windowMs: 15 * 60 * 1000, limit: 200, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { success: false, error: 'Too many sign-in attempts. Try again in a few minutes.' },
  });
  const active = (_req, _res, next) => googleConfig() ? next() : next(paymentError(503, notReady));

  const sessionFor = async user => {
    if (!user || !mobileRoles.includes(user.role)) {
      throw paymentError(403, 'Use the staff website to sign in with a staff account.');
    }
    if (user.status === 'suspended') throw paymentError(403, 'Your account has been suspended by an admin.');
    return { success: true, token: generateToken(user), user: await formatUserResponse(user) };
  };

  router.post('/start', active, attempts, async (_req, res, next) => {
    try {
      const { clientId, redirectUri } = googleConfig();
      const state = random(), appSecret = random(), nonce = random(), googleVerifier = random();
      await GoogleSignIn.create({ _id: state, appSecretHash: digest(appSecret), nonce, googleVerifier,
        status: 'pending', expiresAt: new Date(Date.now() + 10 * 60_000) });
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
        state, nonce, code_challenge: digest(googleVerifier), code_challenge_method: 'S256', prompt: 'select_account',
      }).toString();
      res.json({ success: true, authorizationUrl: url.href, state, appSecret });
    } catch (err) {
      next(err);
    }
  });

  router.get('/callback', async (req, res, next) => {
    const config = googleConfig();
    const { state, code, error } = req.query;
    if (!config || !isCode(state)) return callbackPage(res, '', { error: 'expired' }, 400);
    try {
      const flow = await GoogleSignIn.findOneAndUpdate(
        { _id: state, status: 'pending', expiresAt: { $gt: new Date() } },
        { $set: { status: 'processing' }, $unset: { googleVerifier: 1, nonce: 1 } },
        { new: false }
      );
      if (!flow) return callbackPage(res, state, { error: 'expired' }, 400);
      if (error || typeof code !== 'string' || code.length > 4096 || !code) {
        return callbackPage(res, state, { error: error === 'access_denied' ? 'canceled' : 'failed' });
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
        if (!response.ok) return callbackPage(res, state, { error: 'failed' });
        const { id_token } = await response.json();
        if (typeof id_token !== 'string') return callbackPage(res, state, { error: 'failed' });
        profile = (await google.verifyIdToken({ idToken: id_token, audience: config.clientId })).getPayload();
      } catch {
        return callbackPage(res, state, { error: 'failed' });
      }
      const email = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : '';
      if (typeof profile?.sub !== 'string' || profile.sub.length > 255 || !profile.sub ||
          profile.nonce !== flow.nonce || profile.email_verified !== true || email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return callbackPage(res, state, { error: 'failed' });
      }
      const receipt = random();
      const ready = await GoogleSignIn.updateOne({ _id: state, status: 'processing', expiresAt: { $gt: new Date() } }, {
        $set: { status: 'ready', receiptHash: digest(receipt), identity: {
          subject: profile.sub, email, name: typeof profile.name === 'string' ? profile.name.slice(0, 100) : '',
        } },
      });
      if (!ready.modifiedCount) return callbackPage(res, state, { error: 'expired' }, 400);
      return callbackPage(res, state, { code: receipt });
    } catch (err) {
      next(err);
    }
  });

  router.post('/exchange', active, attempts, async (req, res, next) => {
    const { state, code, appSecret } = req.body ?? {};
    if (![state, code, appSecret].every(isCode)) return next(paymentError(400, expired));
    try {
      const flow = await GoogleSignIn.findOneAndDelete({ _id: state, receiptHash: digest(code), appSecretHash: digest(appSecret),
        status: 'ready', expiresAt: { $gt: new Date() } });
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

  return router;
};

module.exports.verifyGrant = verifyGrant;
