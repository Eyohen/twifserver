'use strict';

// Web Push for staff. A notification the app already records (notifyRoles) is also
// sent to the phones and browsers of the people who would see it in their inbox, so
// it reaches them when the app is closed. Nothing here can fail a request: with no
// keys configured it does nothing, and a send that fails is logged and dropped.
//
// Keys: VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (made once with
// `npx web-push generate-vapid-keys`). VAPID_SUBJECT is optional.
const webpush = require('web-push');

let configured = false;
const configure = () => {
  if (configured) return true;
  const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = process.env;
  if (!publicKey || !privateKey) return false;
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://www.thewayitfits.com', publicKey, privateKey);
  configured = true;
  return true;
};

const publicKey = () => (configure() ? process.env.VAPID_PUBLIC_KEY : null);

// The server only ever sends to the push services browsers use. An address a member of
// staff could choose freely would make this server send requests wherever they pointed it.
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.apple.com', 'web.push.apple.com', 'notify.windows.com'];
const isPushEndpoint = (endpoint) => {
  try {
    const url = new URL(String(endpoint));
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return PUSH_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
  } catch {
    return false;
  }
};

// How urgent a notification is for each role, as agreed: it rides on every notification and
// decides how the phone treats a push. The Owner is not in the agreed list; it is ranked with the Admin.
const PRIORITY_BY_ROLE = {
  owner: 'Very High', admin: 'Very High', production_manager: 'Very High',
  store_manager: 'High', inventory_manager: 'High',
  accounts: 'Medium-High', tailor: 'Medium',
};
const priorityOf = (role) => PRIORITY_BY_ROLE[role] || 'Medium';
// The push service's own scale tops out at "high": the two highest levels ask for it, the rest
// are delivered normally (never "low", which lets a phone hold a message back for hours).
const urgencyOf = (priority) => (['Very High', 'High'].includes(priority) ? 'high' : 'normal');

// Where each role's pages live. Tapping a notification opens that role's Notifications
// page with this one's id, and the page opens the order or invoice it refers to.
const BASE_BY_ROLE = {
  owner: 'owner', admin: 'admin', store_manager: 'store-manager', accounts: 'accounts',
  production_manager: 'production-manager', inventory_manager: 'inventory-manager', tailor: 'tailor',
};
const urlFor = (notification) => {
  const base = BASE_BY_ROLE[notification.recipientRole];
  if (!base) return '/';
  const id = String(notification.id || '');
  return /^[0-9a-f-]{36}$/i.test(id) ? `/${base}/notifications?open=${id}` : `/${base}/notifications`;
};

// What the notification says on the lock screen, and where tapping it goes.
const payloadFor = (notification) => ({
  title: notification.metadata?.title || 'twif',
  body: String(notification.message || '').slice(0, 240),
  tag: notification.id,
  url: urlFor(notification),
  priority: notification.metadata?.priority || priorityOf(notification.recipientRole),
  // Very High stays on the screen until it is dealt with, rather than fading after a few seconds.
  requireInteraction: (notification.metadata?.priority || priorityOf(notification.recipientRole)) === 'Very High',
});

// `visibleTo(notification, staff)` is the inbox's own rule for who sees what, so a
// push never shows someone a notice their inbox would hide. `send` is replaceable for tests.
const pushNotifications = async (db, notifications, visibleTo, send = (subscription, body, options = {}) => webpush.sendNotification(subscription, body, { TTL: 60 * 60 * 12, urgency: options.urgency || 'normal' }), { onlyStaffId = null } = {}) => {
  if (!notifications.length || !configure()) return { sent: 0 };
  const { PushSubscription, StaffUser } = db;
  const roles = [...new Set(notifications.map((item) => item.recipientRole))];
  const subscriptions = (await PushSubscription.findAll({ where: { role: roles, ...(onlyStaffId ? { staffId: onlyStaffId } : {}) } }))
    .filter((sub) => isPushEndpoint(sub.endpoint));
  if (!subscriptions.length) return { sent: 0 };

  const staff = new Map((await StaffUser.findAll({ where: { id: [...new Set(subscriptions.map((sub) => sub.staffId))], status: 'active' } })).map((member) => [member.id, member]));
  let sent = 0;
  for (const notification of notifications) {
    const payload = payloadFor(notification);
    const body = JSON.stringify(payload);
    const urgency = urgencyOf(payload.priority);
    const mine = subscriptions.filter((sub) => sub.role === notification.recipientRole && staff.has(sub.staffId));
    const canSee = new Map();
    for (const sub of mine) {
      if (!canSee.has(sub.staffId)) canSee.set(sub.staffId, await visibleTo(notification, staff.get(sub.staffId)).catch(() => false));
    }
    await Promise.all(mine.filter((sub) => canSee.get(sub.staffId)).map(async (sub) => {
      try {
        await send({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, body, { urgency });
        sent += 1;
      } catch (error) {
        // The browser says this one is gone for good: stop sending to it.
        if (error?.statusCode === 404 || error?.statusCode === 410) await sub.destroy().catch(() => {});
        else console.error('A push notification could not be sent:', error?.statusCode || error?.message);
      }
    }));
  }
  return { sent };
};

module.exports = { PRIORITY_BY_ROLE, priorityOf, urgencyOf, urlFor, isPushEndpoint, publicKey, pushNotifications, payloadFor, configure };
