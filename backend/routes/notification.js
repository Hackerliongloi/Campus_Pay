const express = require('express');
const router = express.Router();
const Notification = require('../models/Notification');
const PushDevice = require('../models/PushDevice');
const { protect, authorize } = require('../middleware/auth');
const { inboxEntries } = require('../utils/notificationInbox');
const { isMobilePushConfigured } = require('../utils/mobilePush');

// Apply auth protection to all routes in this file
router.use(protect);

const subscribers = new Map();
let notificationChanges;
const isDeviceToken = token => typeof token === 'string' && /^[\w:-]{20,4096}$/.test(token);

router.put('/device', authorize('student', 'vendor'), async (req, res, next) => {
  const { token, previousToken } = req.body || {};
  if (!isDeviceToken(token)) return res.status(400).json({ success: false, error: 'Invalid notification token.' });
  if (!Number.isFinite(req.auth.exp)) return res.status(401).json({ success: false, error: 'Sign in again to enable alerts.' });
  if (!isMobilePushConfigured()) return res.status(503).json({ success: false, error: 'Phone alerts are not available yet.' });

  try {
    await PushDevice.updateOne({ token }, { $set: {
      recipient: req.user._id,
      sessionVersion: req.user.sessionVersion,
      expiresAt: new Date(req.auth.exp * 1000),
    } }, { upsert: true });
    if (previousToken !== token && isDeviceToken(previousToken)) {
      await PushDevice.deleteOne({ token: previousToken, recipient: req.user._id });
    }
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

router.delete('/device', authorize('student', 'vendor'), async (req, res, next) => {
  const { token } = req.body || {};
  if (!isDeviceToken(token)) return res.status(400).json({ success: false, error: 'Invalid notification token.' });
  try {
    await PushDevice.deleteOne({ token, recipient: req.user._id });
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});

function startWatchingNotifications() {
  if (notificationChanges) return;
  const stream = Notification.watch([{ $match: { operationType: 'insert' } }]);
  notificationChanges = stream;

  stream.on('change', ({ fullDocument }) => {
    for (const response of subscribers.get(String(fullDocument.recipient)) || []) {
      response.write('data: refresh\n\n');
    }
  });
  const endStreams = () => {
    if (notificationChanges !== stream) return;
    notificationChanges = null;
    for (const responses of subscribers.values()) {
      for (const response of responses) response.end();
    }
    stream.close().catch(() => {});
  };
  stream.on('error', endStreams);
  stream.on('close', endStreams);
}

router.get('/stream', authorize('student'), (req, res, next) => {
  try {
    startWatchingNotifications();
    const recipient = req.user.id;
    const connections = subscribers.get(recipient) || new Set();
    // Limit stale connections while allowing the same student to use multiple devices.
    if (connections.size >= 5) return res.status(429).json({ success: false, error: 'Too many notification connections.' });

    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    connections.add(res);
    subscribers.set(recipient, connections);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15000);
    const expiry = setTimeout(() => res.end(), 120000);
    res.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(expiry);
      connections.delete(res);
      if (!connections.size) subscribers.delete(recipient);
      if (!subscribers.size && notificationChanges) {
        const stream = notificationChanges;
        notificationChanges = null;
        stream.close().catch(() => {});
      }
    });
    res.write('data: refresh\n\n');
  } catch (error) {
    next(error);
  }
});

// @desc    Get user's notifications
// @route   GET /api/notifications
// @access  Private
router.get('/', async (req, res) => {
  try {
    const notifications = await Notification.find({ recipient: req.user.id, ...inboxEntries })
      .sort({ createdAt: -1 })
      .limit(50); // limit to most recent 50 notifications

    res.status(200).json({
      success: true,
      count: notifications.length,
      notifications,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to retrieve notifications. Server error.' });
  }
});

// @desc    Mark all user's notifications as read
// @route   PUT /api/notifications/read
// @access  Private
router.put('/read', async (req, res) => {
  try {
    await Notification.updateMany({ recipient: req.user.id, isRead: false }, { isRead: true });

    res.status(200).json({
      success: true,
      message: 'All notifications marked as read',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to update notifications. Server error.' });
  }
});

// @desc    Mark a specific notification as read
// @route   PUT /api/notifications/:id/read
// @access  Private
router.put('/:id/read', async (req, res) => {
  try {
    const notification = await Notification.findOne({ _id: req.params.id, recipient: req.user.id });

    if (!notification) {
      return res.status(404).json({ success: false, error: 'Notification not found' });
    }

    notification.isRead = true;
    await notification.save();

    res.status(200).json({
      success: true,
      notification,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to update notification. Server error.' });
  }
});

// @desc    Delete a notification
// @route   DELETE /api/notifications/:id
// @access  Private
router.delete('/:id', async (req, res) => {
  try {
    const notification = await Notification.findOneAndDelete({ _id: req.params.id, recipient: req.user.id });

    if (!notification) {
      return res.status(404).json({ success: false, error: 'Notification not found' });
    }

    res.status(200).json({
      success: true,
      message: 'Notification deleted successfully',
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: 'Failed to delete notification. Server error.' });
  }
});

module.exports = router;
