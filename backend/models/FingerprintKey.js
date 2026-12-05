const mongoose = require('mongoose');

const fingerprintKey = new mongoose.Schema({
  _id: String,
  user: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  publicKey: { type: String, required: true },
  sessionVersion: { type: Number, required: true },
  challenge: String,
  challengeExpiresAt: Date,
}, { timestamps: true });

module.exports = mongoose.model('FingerprintKey', fingerprintKey);
