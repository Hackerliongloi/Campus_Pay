const express = require('express');
const jwt = require('jsonwebtoken');
const path = require('node:path');
const User = require('../models/User');
const { protect, authorize, adminAudience, staffRoles } = require('../middleware/auth');
const admin = require('./admin');
const notifications = require('./notification');

const router = express.Router();
const cookieName = 'campus_pay_admin';
const cookieOptions = {
  path: '/admin',
  httpOnly: true,
  sameSite: 'strict',
  secure: process.env.NODE_ENV === 'production',
};
const sessionAge = 2 * 60 * 60;
const assets = path.join(__dirname, '..', 'admin-web');
const productionStaffOrigin = 'https://campuspay-staff.vercel.app';
const fromStaffSite = req => req.get('origin') === productionStaffOrigin;
const sessionCookieOptions = req => ({ ...cookieOptions, secure: cookieOptions.secure || fromStaffSite(req) });
const staffAccount = user => ({ name: user.name, email: user.email, role: user.role });

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://res.cloudinary.com; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  if (!['GET', 'HEAD'].includes(req.method)) {
    const host = req.get('host');
    const origin = req.get('origin');
    const sameOrigin = host && (origin === `https://${host}` || (!cookieOptions.secure && origin === `http://${host}`));
    // The Vercel staff site proxies its session and API requests to this service.
    const allowed = sameOrigin || fromStaffSite(req);
    if (!allowed) return res.status(403).json({ success: false, error: 'Open the Campus Pay admin website to make changes.' });
  }
  next();
});

router.post('/session', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' ||
        !password || Buffer.byteLength(password, 'utf8') > 72) {
      return res.status(400).json({ success: false, error: 'Enter your staff email and password.' });
    }
    const normalized = email.trim().toLowerCase();
    const user = await User.findOne({ role: { $in: staffRoles }, status: 'active', email: { $in: [email.trim(), normalized] } }).select('+password');
    if (!user || !await user.matchPassword(password)) {
      return res.status(401).json({ success: false, error: 'Invalid staff credentials.' });
    }
    const options = sessionCookieOptions(req);
    if (options.secure && !process.env.JWT_SECRET) {
      return res.status(503).json({ success: false, error: 'The administrator website is not configured.' });
    }

    const token = jwt.sign(
      { id: user.id, version: user.sessionVersion }, process.env.JWT_SECRET || 'campus_pay_local_secret_key_123456789',
      { audience: adminAudience, expiresIn: sessionAge }
    );
    res.cookie(cookieName, token, { ...options, maxAge: sessionAge * 1000 });
    res.json({ success: true, user: staffAccount(user) });
  } catch (err) {
    next(err);
  }
});

router.delete('/session', (req, res) => {
  res.clearCookie(cookieName, sessionCookieOptions(req));
  res.json({ success: true });
});

function useAdminCookie(req, _res, next) {
  req.adminWebSession = true;
  const cookie = req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(cookieName + '='));
  req.headers.authorization = cookie ? 'Bearer ' + cookie.slice(cookieName.length + 1) : undefined;
  next();
}

router.get('/session', useAdminCookie, protect, authorize(...staffRoles), (req, res) => {
  res.json({ success: true, user: staffAccount(req.user) });
});
router.use('/api', useAdminCookie, admin);
router.use('/inbox', useAdminCookie, notifications);
router.get('/', (req, res) => {
  if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect(302, '/admin/');
  res.sendFile(path.join(assets, 'index.html'));
});
router.use(express.static(assets, { index: false, redirect: false }));

module.exports = router;
