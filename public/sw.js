// sw.js : a small script the phone keeps running for us while liveConnect is
// closed. It shows alerts and opens the app when one is tapped. Nothing else.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  const { title = 'liveConnect', body = '', tag = 'request' } = e.data?.json() ?? {};
  // Same tag = the repeat replaces the first alert instead of piling up, and
  // "renotify" makes it sound again.
  e.waitUntil(self.registration.showNotification(title, { body, tag, renotify: true, requireInteraction: true, icon: '/icon-192.png', vibrate: [400, 150, 400, 150, 400] }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => new URL(c.url).pathname === '/app');
    return open ? open.focus() : self.clients.openWindow('/app');
  })());
});
