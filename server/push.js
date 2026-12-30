// push.js
// Rings a staff member's phone while liveConnect is closed ("web push"). It is
// free: Apple, Google and Mozilla run the delivery. We send the message to an
// address their browser gave us, encrypted so only that phone can read it.

import fs from 'node:fs';
import * as webpush from 'web-push';

// The phone tells us where to send its alerts. Only the real delivery services
// are accepted, so nobody can make this server call an address of their choice.
const SERVICES = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
export function cleanSubscription(sub) {
  try {
    const url = new URL(sub.endpoint);
    const { p256dh, auth } = sub.keys;
    const key = /^[\w-]{10,200}=*$/;
    if (url.protocol !== 'https:' || url.port || !SERVICES.test(url.hostname) || url.href.length > 1000 || !key.test(p256dh) || !key.test(auth)) return null;
    return { endpoint: url.href, keys: { p256dh, auth } };
  } catch {
    return null;
  }
}

// These keys prove to the delivery services that alerts come from us. Phones
// remember them, so they are made once and kept in the private data folder.
export function createPusher(file) {
  let keys;
  try { keys = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    keys = webpush.generateVAPIDKeys();
    if (file) fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  }
  const vapidDetails = { subject: 'https://github.com/William-franklyn/liveConnect', ...keys };
  return {
    publicKey: keys.publicKey,
    // Resolves to 'gone' when the phone removed the app or blocked alerts.
    async send(subscription, message, { seconds = 60, topic } = {}) {
      try {
        await webpush.sendNotification(subscription, JSON.stringify(message), { vapidDetails, TTL: seconds, urgency: 'high', topic, timeout: 10_000 });
        return 'sent';
      } catch (err) {
        if (err.statusCode === 404 || err.statusCode === 410) return 'gone';
        console.error('[alert] not delivered:', err.statusCode || err.message);
        return 'failed';
      }
    },
  };
}
