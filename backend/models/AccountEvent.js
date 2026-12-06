const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  account: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User' },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  action: { type: String, required: true },
  from: String,
  to: String,
  amountPaise: Number,
  reference: String,
}, { timestamps: { createdAt: true, updatedAt: false } });

schema.index({ account: 1, createdAt: -1, _id: -1 });
schema.index({ actor: 1, createdAt: -1, _id: -1 });

module.exports = mongoose.model('AccountEvent', schema);
