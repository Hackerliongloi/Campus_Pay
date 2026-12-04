const mongoose = require('mongoose');

const BillSchema = new mongoose.Schema({
  vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  amount: { type: Number, required: true },
  description: { type: String, required: true },
  expiresAt: { type: Date, required: true },
  canceledAt: { type: Date, default: null },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', default: null },
}, { timestamps: true });

BillSchema.methods.toSummary = function () {
  const status = this.payment ? 'paid'
    : this.canceledAt ? 'canceled'
      : this.expiresAt <= new Date() ? 'expired' : 'open';
  return { id: this.id, amount: this.amount, description: this.description, expiresAt: this.expiresAt, status };
};

module.exports = mongoose.model('Bill', BillSchema);
