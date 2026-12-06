const mongoose = require('mongoose');

const NotificationSchema = new mongoose.Schema(
  {
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    title: {
      type: String,
      required: true,
    },
    message: {
      type: String,
      required: true,
    },
    type: {
      type: String,
      enum: ['system', 'transaction', 'kyc', 'complaint'],
      default: 'system',
    },
    isRead: {
      type: Boolean,
      default: false,
    },
    pushNextAt: { type: Date, default: Date.now, select: false },
    pushAttempts: { type: Number, default: 0, select: false },
  },
  {
    timestamps: true,
  }
);

NotificationSchema.index({ pushNextAt: 1 }, { sparse: true });

module.exports = mongoose.model('Notification', NotificationSchema);
