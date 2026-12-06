const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  token: { type: String, required: true, unique: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  sessionVersion: { type: Number, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
});

module.exports = mongoose.model('PushDevice', schema);
