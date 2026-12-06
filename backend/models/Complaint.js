const mongoose = require('mongoose');

const ComplaintSchema = new mongoose.Schema({
  student: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  title: {
    type: String,
    required: [true, 'Please add a title'],
    trim: true,
  },
  description: {
    type: String,
    required: [true, 'Please add a description'],
  },
  screenshot: {
    type: String,
    default: '',
  },
  status: {
    type: String,
    enum: ['open', 'in-progress', 'resolved'],
    default: 'open',
  },
  response: {
    type: String,
    default: '',
  },
  escalatedAt: Date,
  escalatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', select: false },
  escalationReason: { type: String, select: false },
  resolvedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
}, {
  timestamps: true,
});

ComplaintSchema.index({ student: 1, createdAt: -1, _id: -1 });
ComplaintSchema.index({ resolvedBy: 1, status: 1 }, { sparse: true });
ComplaintSchema.index({ escalatedBy: 1 }, { sparse: true });

module.exports = mongoose.model('Complaint', ComplaintSchema);
