const mongoose = require('mongoose');
const crypto = require('crypto');

const TransactionSchema = new mongoose.Schema({
  transaction_id: {
    type: String,
    unique: true,
    required: true,
    default: () => 'TXN' + crypto.randomBytes(8).toString('hex').toUpperCase(),
  },
  sender: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null, // null if loading funds from bank/card
  },
  receiver: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null, // null if redeeming out to a bank account
  },
  bill: { type: mongoose.Schema.Types.ObjectId, ref: 'Bill' },
  originalPayment: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction' },
  refundedPaise: { type: Number, default: 0 },
  feeAdjustmentPaise: Number,
  requestId: String,
  payoutBank: {
    type: new mongoose.Schema({ bankName: String, accountNo: String, ifsc: String }, { _id: false }),
    select: false,
  },
  transferReference: String,
  amount: {
    type: Number,
    required: [true, 'Please add an amount'],
  },
  type: {
    type: String,
    enum: ['pay', 'add', 'send', 'redeem', 'add_institute_funds', 'refund', 'fee_payment'],
    required: [true, 'Please add transaction type'],
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'success', 'failed'],
    default: 'success',
  },
  description: {
    type: String,
    trim: true,
  },
}, {
  timestamps: true,
});

TransactionSchema.index({ sender: 1, requestId: 1 }, {
  unique: true,
  partialFilterExpression: { requestId: { $type: 'string' } },
});
TransactionSchema.index({ sender: 1, createdAt: -1 });
TransactionSchema.index({ receiver: 1, createdAt: -1 });

module.exports = mongoose.model('Transaction', TransactionSchema);
