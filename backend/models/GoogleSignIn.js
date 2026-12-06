const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  _id: String,
  appSecretHash: { type: String, required: true },
  nonce: String,
  googleVerifier: String,
  status: { type: String, enum: ['pending', 'processing', 'ready'], required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
  receiptHash: String,
  mpinAccount: mongoose.Schema.Types.ObjectId,
  mpinSessionVersion: Number,
  identity: {
    subject: String,
    email: String,
    name: String,
  },
}, { versionKey: false });

module.exports = mongoose.model('GoogleSignIn', schema);
