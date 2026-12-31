// sw.js : a small script the phone keeps for us while liveConnect is closed. It
// shows alerts, opens the app when one is tapped, and explains it when the app
// cannot reach liveConnect. It keeps no copies of pages, so updates show at once.

importScripts('/phrase.js');
// The phrase book of the language this person chose, left here by i18n.js.
async function inMyLanguage() {
  try { return makePhrases(await (await caches.match('/words')).json()); } catch { return (text) => text; }
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let msg = { title: 'liveConnect', body: '', tag: 'request', at: Date.now(), ...e.data?.json() };
  e.waitUntil((async () => {
    // Alerts can arrive in the wrong order. A late ring must not cover the newer
    // news that a colleague picked it up, so keep whichever was sent last.
    const [shown] = await self.registration.getNotifications({ tag: msg.tag });
    if (shown?.data?.at > msg.at) msg = shown.data;
    // Same tag = it replaces the earlier alert instead of piling up, and
    // "renotify" makes a ring sound again. News for the others stays quiet where
    // the phone allows that.
    const t = await inMyLanguage();
    await self.registration.showNotification(t(msg.title), {
      body: t(msg.body), tag: msg.tag, data: msg, icon: '/icon-192.png',
      ...(msg.quiet ? { silent: true } : { renotify: true, requireInteraction: true, vibrate: [400, 150, 400, 150, 400] }),
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => new URL(c.url).pathname === '/app');
    return open ? open.focus() : self.clients.openWindow('/app');
  })());
});

const lostPage = (t) => `<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>liveConnect</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-content:center;gap:14px;padding:28px;box-sizing:border-box;background:#000;color:#fff;font:17px/1.5 system-ui;text-align:center}h1{margin:0;font-size:26px}p{margin:0;color:#c4c4c4}button{justify-self:center;margin-top:10px;min-height:50px;padding:0 26px;border:0;border-radius:14px;background:#fff;color:#000;font:600 17px system-ui}</style>
<h1>${t('Cannot reach liveConnect')}</h1><p>${t('Check your internet. If liveConnect was restarted with a new address, remove this app and scan the new code.')}</p><button onclick="location.reload()">${t('Try again')}</button></html>`;
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate' || new URL(e.request.url).pathname !== '/app') return;
  const lost = async () => new Response(lostPage(await inMyLanguage()), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8' } });
  // 502 and above come from the company that carries the link, not from us.
  e.respondWith(fetch(e.request).then((res) => (res.status >= 502 ? lost() : res), lost));
});
