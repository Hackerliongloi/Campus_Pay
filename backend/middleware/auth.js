const jwt = require('jsonwebtoken');
const User = require('../models/User');

const adminAudience = 'campus-pay-admin';
exports.adminAudience = adminAudience;

// Protect routes
exports.protect = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    // Set token from Bearer token in header
    token = req.headers.authorization.split(' ')[1];
  }

  // Make sure token exists
  if (!token) {
    return res.status(401).json({ success: false, error: 'Not authorized to access this route' });
  }

  try {
    // Verify token
    const secret = process.env.JWT_SECRET || 'campus_pay_local_secret_key_123456789';
    const decoded = jwt.verify(token, secret, req.adminWebSession ? { audience: adminAudience } : undefined);
    if (!req.adminWebSession && decoded.aud === adminAudience) {
      return res.status(401).json({ success: false, error: 'Use the administrator website for this session.' });
    }

    // Get user from token
    req.user = await User.findById(decoded.id);

    if (!req.user) {
      return res.status(401).json({ success: false, error: 'User no longer exists' });
    }

    if ((decoded.version ?? 0) !== req.user.sessionVersion) {
      return res.status(401).json({ success: false, error: 'Session expired. Please sign in again.' });
    }

    if (req.adminWebSession && (req.user.role !== 'admin' || req.user.status !== 'active')) {
      return res.status(403).json({ success: false, error: 'An active administrator account is required.' });
    }
    if (req.user.status === 'suspended') {
      return res.status(403).json({ success: false, error: 'Your account has been suspended' });
    }

    req.auth = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, error: 'Not authorized to access this route' });
  }
};

// Grant access to specific roles
exports.authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: `User role ${req.user ? req.user.role : 'guest'} is not authorized to access this route`,
      });
    }
    next();
  };
};
