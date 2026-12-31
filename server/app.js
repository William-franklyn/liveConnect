// app.js
// Puts the parts together and serves the pages with plain node:http.
// index.js starts it for real; the tests start it with short timers.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { openDb, syncStaff, checkOrg, newSecret } from './db.js';
import { Desk } from './desk.js';
import { Hub } from './hub.js';
import { COMPLETE, wordsFor } from './words.js';
import { activity } from './activity.js';
import { createPusher } from './push.js';
import { RateLimit, clientIp, isLocal, pinOk } from './safety.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// Changes only when the pages themselves change, not at every restart. Phones
// keep an app open for days, so an open page compares this and reloads itself.
const VERSION = crypto.createHash('sha256').update(fs.readdirSync(PUBLIC, { recursive: true }).filter((f) => /\.(js|css|html|json)$/.test(f)).sort()
  .map((f) => f + fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\0')).digest('hex').slice(0, 12);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
// Change this date whenever the terms in public/help.html change. Every request
// saves which version the customer agreed to.
const TERMS = '2026-12-30c';

const PAGES = { '/': 'index.html', '/help': 'help.html', '/admin': 'staff.html', '/staff': 'staff.html', '/join': 'staff.html', '/app': 'staff.html', '/activity': 'activity.html' };
// The words under the button on the company's own website.
const WIDGET = {
  now: 'A person is available now', backup: 'On-call staff are available', phone: 'We can alert someone for you',
  busy: 'Our team is helping others', none: 'Nobody is available right now',
};
const HEADERS = {
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Only our own files may run as scripts, and no other site may frame us.
  'content-security-policy': "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'",
};

export function createApp({ org, dbFile, newKeys = false, tls = null, iceServers = [], timing = {}, notify = {}, pusher = null }) {
  checkOrg(org);
  org = { ...org }; // our own copy: the language can change while we run
  const db = openDb(dbFile);
  const issuedKeys = syncStaff(db, org, { newKeys });
  const desk = new Desk(db, org);
  // What the person who set the company up chose wins over the settings file.
  const chosen = db.prepare('SELECT language, guests FROM companies WHERE org_id = ?').get(org.id);
  if (chosen) Object.assign(org, chosen);
  if (!COMPLETE.includes(org.language)) org.language = null; // null: nobody has chosen yet
  const chooseLanguage = ({ language, guests }) => {
    if (!COMPLETE.includes(language)) throw new Error('Choose a language from the list.');
    Object.assign(org, { language, guests: guests === 'auto' ? 'auto' : 'company' });
    db.prepare('INSERT OR REPLACE INTO companies (org_id, language, guests) VALUES (?, ?, ?)').run(org.id, org.language, org.guests);
  };
  const clean = ({ role, email }) => ({ role: String(role ?? ''), email: String(email ?? '').trim() });
  // The address customers should open. index.js fills it in once it knows it.
  let customerUrl = '';
  let linkNote = ''; // shown on the admin page when something is wrong with the link
  let isPublic = false; // phones only install the staff app from a real public address
  const origin = () => (customerUrl ? new URL(customerUrl).origin : '');
  pusher ??= createPusher(dbFile === ':memory:' ? null : path.join(path.dirname(dbFile), 'push-keys.json'));
  const hub = new Hub(desk, { iceServers, notify, pusher, linkBase: origin, ...timing });
  const codeTries = new RateLimit(5, 10 * 60_000);
  const allCodeTries = new RateLimit(30, 10 * 60_000); // for everyone together, against guessing from many addresses
  const laterTries = new RateLimit(30, 10 * 60_000);
  const newRequests = new RateLimit(5, 10 * 60_000); // 5 requests per address per 10 minutes

  const json = (res, status, body) => {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const handler = async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'GET' && pathname === '/api/config') return json(res, 200, { name: org.name, referenceLabel: org.referenceLabel, demo: org.demo, categories: org.categories, customerUrl, appUrl: isPublic ? `${origin()}/app` : '', pushKey: pusher.publicKey, linkNote, terms: TERMS, version: VERSION });
    if (req.method === 'GET' && (pathname === '/qr.svg' || pathname === '/qr-app.svg') && customerUrl) {
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/svg+xml' });
      return res.end(await QRCode.toString(pathname === '/qr-app.svg' ? `${origin()}/app` : customerUrl, { type: 'svg', margin: 2 }));
    }
    if (req.method === 'GET' && pathname === '/api/availability') {
      res.setHeader('access-control-allow-origin', '*'); // the widget asks from the hotel's own website
      const status = desk.availability();
      const t = wordsFor(org.language);
      const face = desk.face();
      return json(res, 200, { status, title: t('Talk to a human'), text: t(face ? `${face.name} is online now` : WIDGET[status]), photo: face ? face.photo : null });
    }
    if (req.method === 'GET' && pathname.startsWith('/photo/')) {
      const jpeg = desk.photo(pathname.slice(7));
      if (!jpeg) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/jpeg', 'cross-origin-resource-policy': 'cross-origin' });
      return res.end(jpeg);
    }
    // After a call: "keep me posted" or "schedule a call".
    if (req.method === 'POST' && pathname === '/api/later') {
      const body = await readBody(req, 2048).then(JSON.parse).catch(() => null);
      if (!body) return json(res, 400, { error: 'That request could not be read.' });
      if (!laterTries.allow(clientIp(req))) return json(res, 429, { error: 'Too many tries. Please wait a few minutes.' });
      if (body.again) { // someone opened their link
        const f = hub.later.byToken(body.again);
        if (!f) return json(res, 404, { error: 'This link no longer works. You can still ask for help.' });
        if (body.fixed) hub.thanked(f, hub.later.fixed(body.again));
        const now = hub.later.get(f.id), who = hub.later.owner(f), r = desk.request(f.request_id);
        return json(res, 200, { state: now.state, kind: f.kind, at: f.call_at, ready: !!f.sent_at, note: f.note, person: who?.name || null, photo: who ? desk.myPhoto(who.id) : null, topic: org.categories[r.category] || r.category });
      }
      const from = { ip: clientIp(req), device: /(?:^|;\s*)device=([\w-]{20,60})(?:;|$)/.exec(req.headers.cookie || '')?.[1] };
      if (desk.isBlocked(from)) return json(res, 403, { error: `You cannot start a request here right now. Please contact ${org.name} another way.` });
      try {
        const f = hub.later.add(body.token, body);
        let mailed = false;
        if (f.kind === 'call' && notify.hasEmail) mailed = await hub.mailLater('booked', f).then(() => true, (err) => (console.error('[later] email failed:', err.message), false));
        return json(res, 200, { link: hub.laterLink(f), mailed });
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }
    // Admin page: check the PIN, then say who you can sign in as.
    if (req.method === 'POST' && pathname === '/api/admin') {
      const body = await readBody(req, 1024).then(JSON.parse).catch(() => null);
      if (!pinOk(req, body?.pin)) return json(res, 403, { error: !isLocal(req) ? 'The admin page only works on the laptop or its Wi-Fi.' : 'Wrong PIN.' });
      try {
        if (body.company) chooseLanguage(body.company);
        if (body.remove) desk.removePerson(body.remove);
        const id = body.add ? desk.addPerson(body.add.name, body.add.step, clean(body.add)) : null;
        if (body.edit) desk.editPerson(body.edit.id, { ...body.edit, ...clean(body.edit) });
        return json(res, 200, { staff: desk.team(), steps: org.steps.map((s) => s.name), email: !!notify.hasEmail, company: { language: org.language, guests: org.guests }, id });
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }
    // The owner's overview. Same rule as the admin page: PIN, and never from outside.
    if (req.method === 'POST' && pathname === '/api/activity') {
      const body = await readBody(req, 1024).then(JSON.parse).catch(() => null);
      if (!pinOk(req, body?.pin)) return json(res, 403, { error: !isLocal(req) ? 'This page only works on the laptop or its Wi-Fi.' : 'Wrong PIN.' });
      if (body.unblock) desk.unblock(body.unblock);
      return json(res, 200, { ...activity(db, org, { days: body.days === 7 ? 7 : 1 }), blocks: desk.blocks() });
    }
    // A phone types the short code from the dashboard and gets its own key.
    if (req.method === 'POST' && pathname === '/api/phone') {
      const body = await readBody(req, 1024).then(JSON.parse).catch(() => null);
      if (!codeTries.allow(clientIp(req)) || !allCodeTries.allow('all')) return json(res, 429, { error: 'Too many tries. Please wait a few minutes.' });
      const key = hub.useCode(body?.code);
      return key ? json(res, 200, { key }) : json(res, 403, { error: 'That code is wrong or has expired. Get a new one from the dashboard.' });
    }
    if (req.method === 'POST' && pathname === '/api/requests') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 8 * 1024));
      } catch {
        return json(res, 400, { error: 'That request could not be read.' });
      }
      // The page asks first, but the server must not take the page's word for it.
      if (body?.agreed !== TERMS) return json(res, 400, { error: 'Please agree to the terms first. Refresh the page to see them.' });
      const from = { ip: clientIp(req), device: /(?:^|;\s*)device=([\w-]{20,60})(?:;|$)/.exec(req.headers.cookie || '')?.[1] };
      if (desk.isBlocked(from)) return json(res, 403, { error: `You cannot start a request here right now. Please contact ${org.name} another way.` });
      if (!newRequests.allow(from.ip)) return json(res, 429, { error: 'Too many requests from this connection. Please wait a few minutes.' });
      if (body.again) { // back through the link of a promise: they need not explain it all again
        from.again = hub.later.byToken(body.again);
        const old = from.again && desk.request(from.again.request_id);
        if (!old) return json(res, 404, { error: 'This link no longer works. You can still ask for help.' });
        Object.assign(body, { category: old.category, name: old.customer_name, description: old.description, bookingRef: old.booking_ref });
      }
      try {
        // A random number that only says "the same browser as before". The page
        // cannot read it. It is what a block is attached to.
        from.device ??= newSecret();
        const made = desk.create(body, Date.now(), from);
        res.setHeader('set-cookie', `device=${from.device}; Path=/; Max-Age=${90 * 86400}; HttpOnly; SameSite=Lax${isLocal(req) && !req.socket.encrypted ? '' : '; Secure'}`);
        return json(res, 201, made);
      } catch (err) {
        return json(res, 400, { error: err.message });
      }
    }
    const file = PAGES[pathname] || (/^\/(fonts\/|cities\/|words\/)?[\w-]+\.(js|json|css|svg|woff2|webp|png|webmanifest)$/.test(pathname) ? pathname.slice(1) : null);
    if (req.method !== 'GET' || !file) return json(res, 404, { error: 'Not found' });
    fs.readFile(path.join(PUBLIC, file), (err, data) => {
      if (err) return json(res, 404, { error: 'Not found' });
      const keep = /\.(webp|woff2)$/.test(file) ? { 'cache-control': 'public, max-age=604800' } : {}; // photos and fonts: a week
      res.writeHead(200, { ...HEADERS, 'content-type': TYPES[path.extname(file)], ...keep });
      // The company's language is in the page from the first moment, so nothing flashes in English.
      if (file.endsWith('.html') && org.language) data = String(data).replace('<html lang="en">', `<html lang="${org.language}" data-company="${org.language}" data-guests="${org.guests === 'auto' ? 'auto' : 'company'}">`);
      res.end(data);
    });
  };
  const safe = (req, res) => handler(req, res).catch((err) => {
    console.error('[http]', err);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong on our side.' });
  });

  const servers = [http.createServer(safe)];
  if (tls) servers.push(https.createServer({ key: tls.key, cert: tls.cert }, safe));
  for (const s of servers) hub.attach(s);

  return {
    db, desk, hub, issuedKeys,
    server: servers[0],
    secureServer: servers[1] || null,
    setCustomerUrl(url, { online = false, note = '' } = {}) { customerUrl = url; isPublic = online; linkNote = note; },
    async close() {
      hub.close();
      await Promise.all(servers.map((s) => new Promise((done) => { s.close(done); s.closeAllConnections(); })));
      db.close();
    },
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Too large')); req.resume(); } else parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}
