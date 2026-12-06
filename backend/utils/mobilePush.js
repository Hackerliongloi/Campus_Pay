const { GoogleAuth } = require('google-auth-library');
const Notification = require('../models/Notification');
const PushDevice = require('../models/PushDevice');
const User = require('../models/User');
const { inboxEntries } = require('./notificationInbox');

const channelId = 'campus-pay-updates';
const leaseMs = 60_000;
const maxAttempts = 5;
const freshnessMs = 60 * 60_000;
let configured = false;

async function sendToDevice(device, notification, unread, url, accessToken) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ message: {
      token: device.token,
      notification: {
        title: notification.title.trim().slice(0, 100) || 'CampusPay',
        body: notification.message.trim().slice(0, 250),
      },
      data: { screen: 'AccountNotifications' },
      android: {
        priority: 'HIGH',
        ttl: '3600s',
        notification: {
          channel_id: channelId,
          icon: 'notification_icon',
          color: '#184CCB',
          notification_count: unread,
          tag: String(notification._id),
          visibility: 'PRIVATE',
        },
      },
    } }),
  });
  if (response.ok) return;
  const result = await response.json().catch(() => null);
  if (result?.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) {
    await PushDevice.deleteOne({ _id: device._id, token: device.token, recipient: device.recipient });
    return;
  }
  throw new Error(`FCM delivery returned HTTP ${response.status}`);
}

async function deliver(notification, auth, url) {
  if (notification.isRead) return;
  const user = await User.findById(notification.recipient).select('role status sessionVersion');
  if (!user || !['student', 'vendor'].includes(user.role) || user.status === 'suspended') return;
  const devices = await PushDevice.find({
    recipient: user._id, sessionVersion: user.sessionVersion, expiresAt: { $gt: new Date() },
  }).limit(20).lean();
  if (!devices.length) return;
  const [accessToken, unread] = await Promise.all([
    auth.getAccessToken(),
    Notification.countDocuments({ recipient: user._id, isRead: false, ...inboxEntries }),
  ]);
  if (!accessToken) throw new Error('FCM access token unavailable');
  await Promise.all(devices.map(device => sendToDevice(device, notification, unread, url, accessToken)));
}

function startMobilePush() {
  const value = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!value) return;
  let auth;
  let url;
  try {
    const credentials = JSON.parse(value);
    if (credentials.type !== 'service_account' || !/^[a-z][a-z0-9-]+$/.test(credentials.project_id) ||
        !credentials.client_email || !credentials.private_key) throw new Error('Invalid service account');
    auth = new GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
    url = `https://fcm.googleapis.com/v1/projects/${credentials.project_id}/messages:send`;
    configured = true;
  } catch {
    console.error('Mobile push disabled: check FIREBASE_SERVICE_ACCOUNT_JSON.');
    return;
  }

  async function dispatch() {
    const now = Date.now();
    const recent = new Date(now - freshnessMs);
    await Notification.updateMany(
      { pushNextAt: { $lte: new Date(now) }, createdAt: { $lt: recent } },
      { $unset: { pushNextAt: 1 } }
    );
    // A lease prevents two Render instances from sending the same queued update during a rollout.
    const notifications = await Notification.find({
      ...inboxEntries, pushNextAt: { $lte: new Date(now) }, createdAt: { $gte: recent },
    }).sort({ pushNextAt: 1 }).select('_id').limit(10).lean();
    await Promise.all(notifications.map(async ({ _id }) => {
      const lease = new Date(Date.now() + leaseMs);
      const notification = await Notification.findOneAndUpdate(
        { _id, pushNextAt: { $lte: new Date(now) } },
        { $set: { pushNextAt: lease }, $inc: { pushAttempts: 1 } },
        { new: true }
      ).select('+pushAttempts');
      if (!notification) return;
      let update = { $unset: { pushNextAt: 1 } };
      try {
        await deliver(notification, auth, url);
      } catch (err) {
        console.error('Mobile push delivery failed:', err.message);
        if (notification.pushAttempts < maxAttempts) {
          update = { $set: { pushNextAt: new Date(Date.now() + leaseMs * notification.pushAttempts) } };
        }
      }
      await Notification.updateOne({ _id, pushNextAt: lease }, update);
    }));
  }

  async function poll() {
    try {
      await dispatch();
    } catch {
      console.error('Could not process mobile notifications. Retrying.');
    } finally {
      setTimeout(poll, 5000).unref();
    }
  }
  void poll();
}

module.exports = { startMobilePush, isMobilePushConfigured: () => configured };
