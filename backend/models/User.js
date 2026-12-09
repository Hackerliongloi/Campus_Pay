const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const UserSchema = new mongoose.Schema({
  name: {
    type: String,
    required: [true, 'Please add a name'],
    trim: true,
  },
  username: {
    type: String,
  },
  email: {
    type: String,
    required: [true, 'Please add an email'],
    unique: true,
    match: [
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
      'Please add a valid email',
    ],
  },
  password: {
    type: String,
    required: [function () { return !this.googleSubject; }, 'Please add a password'],
    minlength: 6,
    select: false, // Don't return password by default
  },
  role: {
    type: String,
    enum: ['student', 'vendor', 'admin', 'subadmin'],
    default: 'student',
  },
  sessionVersion: { type: Number, default: 0 },
  isVerified: {
    type: Boolean,
    default: false,
  },
  status: {
    type: String,
    enum: ['active', 'suspended', 'frozen'],
    default: 'active',
  },
  profileImage: {
    type: String,
    default: '',
  },

  // Student specific fields
  walletBalance: {
    type: Number,
    default: 0,
  },
  walletActivityVersion: { type: Number, default: 0, select: false },
  walletReviewDocument: String,
  restoreFrozenWalletOnUnsuspend: Boolean,
  mpin: {
    type: String,
    select: false, // Don't return MPIN by default
  },

  // Vendor specific fields
  kycStatus: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending',
  },
  kycDocument: {
    type: String,
    default: '',
  },
  kycSubmittedAt: Date,
  kycReviewedAt: Date,
  kycRejectionReason: { type: String, default: '' },
  kycVerifiedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  bankDetails: {
    accountNo: { type: String, default: '' },
    ifsc: { type: String, default: '' },
    bankName: { type: String, default: '' },
  },
  totalEarnings: {
    type: Number,
    default: 0,
  },

  passwordReset: {
    type: new mongoose.Schema({
      digest: String,
      requestedAt: Date,
      expiresAt: Date,
    }, { _id: false }),
    select: false,
  },

  googleSubject: String,
}, {
  timestamps: true,
});

UserSchema.index({ googleSubject: 1 }, { unique: true, partialFilterExpression: { googleSubject: { $type: 'string' } } });
UserSchema.index({ username: 1 }, { unique: true, partialFilterExpression: { username: { $type: 'string' } } });
UserSchema.index({ 'passwordReset.digest': 1 }, { sparse: true });
UserSchema.index({ role: 1, status: 1, _id: 1 });
UserSchema.index({ role: 1, createdAt: -1, _id: -1 });
UserSchema.index({ kycVerifiedBy: 1 });

// Hash password before saving
UserSchema.pre('save', async function (next) {
  if (!this.isModified('password')) {
    return next();
  }
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// Hash MPIN before saving if modified
UserSchema.pre('save', async function (next) {
  if (!this.isModified('mpin') || !this.mpin) {
    return next();
  }
  const salt = await bcrypt.genSalt(10);
  this.mpin = await bcrypt.hash(this.mpin, salt);
  next();
});

// Compare password
UserSchema.methods.matchPassword = async function (enteredPassword) {
  return !!this.password && await bcrypt.compare(enteredPassword, this.password);
};

// Compare MPIN
UserSchema.methods.matchMpin = async function (enteredMpin) {
  if (!this.mpin) return false;
  return await bcrypt.compare(enteredMpin, this.mpin);
};

module.exports = mongoose.model('User', UserSchema);
