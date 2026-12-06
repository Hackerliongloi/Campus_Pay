const express = require('express');
const mongoose = require('mongoose');
const { recordAccountEvent } = require('../utils/accountAudit');
const { createHash, createPublicKey, randomBytes, verify } = require('crypto');
const FingerprintKey = require('../models/FingerprintKey');
const User = require('../models/User');
const { protect, staffRoles } = require('../middleware/auth');

const idPattern = /^[a-f0-9]{64}$/;
const badProof = { success: false, error: 'Fingerprint sign-in could not be verified. Use your password to sign in.' };
const bytes = (value, maxLength) => typeof value === 'string' && value.length <= maxLength &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? Buffer.from(value, 'base64') : null;
const challengeLifetime = 120000;

module.exports = function fingerprintRouter(generateToken, formatUserResponse) {
  const router = express.Router();

  router.post('/register', protect, async (req, res, next) => {
    const publicKey = bytes(req.body.publicKey, 256);
    const proof = bytes(req.body.proof, 128);
    if (!publicKey || !proof) return res.status(400).json(badProof);

    try {
      const recentPassword = req.auth.method === 'password' && req.auth.iat >= Date.now() / 1000 - 600;
      if (!recentPassword) {
        const password = req.body.password;
        const user = await User.findById(req.user.id).select('+password');
        if (!user || typeof password !== 'string' || !password || Buffer.byteLength(password) > 72 ||
          !await user.matchPassword(password)) {
          return res.status(403).json({ success: false, error: 'Confirm your Campus Pay password to enable fingerprint sign-in.' });
        }
      }

      let key;
      try {
        key = createPublicKey({ key: publicKey, format: 'der', type: 'spki' });
        if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
          !verify('sha256', Buffer.from(`campus-pay/fingerprint/enroll/v1:${req.user.id}`), key, proof)) {
          return res.status(400).json(badProof);
        }
      } catch {
        return res.status(400).json(badProof);
      }
      const der = key.export({ type: 'spki', format: 'der' });
      const keyId = createHash('sha256').update(der).digest('hex');
      await mongoose.connection.transaction(async session => {
        await FingerprintKey.updateOne({ _id: keyId, user: req.user.id },
        { $set: { publicKey: der.toString('base64'), sessionVersion: req.user.sessionVersion },
          $unset: { challenge: 1, challengeExpiresAt: 1 } }, { upsert: true, session });
        await recordAccountEvent({ account: req.user.id, actor: req.user.id, action: 'Fingerprint sign-in enrolled' }, session);
      });
      res.status(201).json({ success: true, keyId });
    } catch (err) {
      if (err.code === 11000) return res.status(409).json(badProof);
      next(err);
    }
  });

  router.delete('/:keyId', protect, async (req, res, next) => {
    try {
      await mongoose.connection.transaction(async session => {
        const result = await FingerprintKey.deleteOne({ _id: req.params.keyId, user: req.user.id }, { session });
        if (result.deletedCount) await recordAccountEvent({ account: req.user.id, actor: req.user.id, action: 'Fingerprint sign-in removed' }, session);
      });
      res.json({ success: true });
    } catch (err) {
      next(err);
    }
  });

  async function findCredential(body) {
    const { keyId } = body;
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!email || email.length > 254 || typeof keyId !== 'string' || !idPattern.test(keyId)) return {};
    const credential = await FingerprintKey.findById(keyId);
    if (!credential) return {};
    const user = await User.findById(credential.user);
    if (!user || staffRoles.includes(user.role) || user.email.toLowerCase() !== email.toLowerCase() || user.status === 'suspended' ||
      user.sessionVersion !== credential.sessionVersion) return {};
    return { user, credential };
  }

  router.post('/challenge', async (req, res, next) => {
    try {
      const { credential } = await findCredential(req.body);
      if (!credential) return res.status(401).json(badProof);
      const challenge = `campus-pay/fingerprint/login/v1:${randomBytes(32).toString('hex')}`;
      const updated = await FingerprintKey.updateOne({ _id: credential.id, sessionVersion: credential.sessionVersion },
        { $set: { challenge, challengeExpiresAt: new Date(Date.now() + challengeLifetime) } });
      if (!updated.matchedCount) return res.status(401).json(badProof);
      res.set('Cache-Control', 'no-store').json({ success: true, challenge });
    } catch (err) {
      next(err);
    }
  });

  router.post('/verify', async (req, res, next) => {
    const signature = bytes(req.body.signature, 128);
    const { challenge } = req.body;
    if (!signature || typeof challenge !== 'string') return res.status(401).json(badProof);
    try {
      const { credential, user } = await findCredential(req.body);
      if (!credential || credential.challenge !== challenge || credential.challengeExpiresAt <= new Date() ||
        !verify('sha256', Buffer.from(challenge), {
          key: Buffer.from(credential.publicKey, 'base64'), type: 'spki', format: 'der',
        }, signature)) return res.status(401).json(badProof);

      const consumed = await FingerprintKey.updateOne({
        _id: credential.id, challenge, sessionVersion: user.sessionVersion, challengeExpiresAt: { $gt: new Date() },
      }, { $unset: { challenge: 1, challengeExpiresAt: 1 } });
      if (!consumed.modifiedCount) return res.status(401).json(badProof);
      res.set('Cache-Control', 'no-store').json({ success: true, token: generateToken(user), user: await formatUserResponse(user) });
    } catch (err) {
      next(err);
    }
  });

  return router;
};
