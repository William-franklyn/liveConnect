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
import { conversation, insights, removeConversation, saveNote, saveStory } from './insights.js';
import { exampleDb } from './example.js';
import { RateLimit, clientIp, cookie, isLocal, isPrivate, isThisMachine, pinOk, sameOrigin } from './safety.js';
import { Accounts, KEEP_SIGNED_IN, atLeast } from './accounts.js';
import { Backups, EXPORTS, audit, readLog } from './records.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// Changes only when the pages themselves change, not at every restart. Phones
// keep an app open for days, so an open page compares this and reloads itself.
const VERSION = crypto.createHash('sha256').update(fs.readdirSync(PUBLIC, { recursive: true }).filter((f) => /\.(js|css|html|json)$/.test(f)).sort()
  .map((f) => f + fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\0')).digest('hex').slice(0, 12);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
// Change this date whenever the terms in public/help.html change. Every request
// saves which version the customer agreed to.
const TERMS = '2026-12-31';

const PAGES = { '/': 'index.html', '/help': 'help.html', '/admin': 'staff.html', '/staff': 'staff.html', '/join': 'staff.html', '/app': 'staff.html', '/activity': 'activity.html', '/insights': 'insights.html', '/manage': 'manage.html', '/welcome': 'welcome.html' };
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
  const accounts = new Accounts(desk);
  const backups = new Backups(db, dbFile);
  const hub = new Hub(desk, { accounts, iceServers, notify, pusher, linkBase: origin, ...timing });
  let example = null; // the made-up hotel, only made when someone asks to see it
  const codeTries = new RateLimit(5, 10 * 60_000);
  const allCodeTries = new RateLimit(30, 10 * 60_000); // for everyone together, against guessing from many addresses
  const signInTries = new RateLimit(10, 10 * 60_000); // per address
  const nameTries = new RateLimit(20, 10 * 60_000); // per account, against guessing from many addresses
  const mails = new RateLimit(10, 10 * 60_000);
  const backUp = () => { try { backups.daily(); } catch (err) { console.error('[backup]', err.message); } };
  backUp();
  const backupTimer = setInterval(backUp, 60 * 60_000);
  const laterTries = new RateLimit(30, 10 * 60_000);
  const newRequests = new RateLimit(5, 10 * 60_000); // 5 requests per address per 10 minutes

  const json = (res, status, body) => {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const note = (req, actor, action, more = {}) => audit(db, org, actor, action, { ip: clientIp(req), ...more });
  // Who is asking? Their own account, or in the demo anyone with the PIN.
  const actorOf = (req, pin) => {
    if (!sameOrigin(req)) return null;
    if (!accounts.managed()) return pinOk(req, pin) ? { id: null, name: 'Demo PIN', access: 'owner', demo: true } : null;
    const s = accounts.session(cookie(req, 'staff'));
    return s && { id: s.person.id, name: s.person.name, email: s.person.email, access: s.person.access, keyHash: s.keyHash };
  };
  const denied = (req, res, actor) => json(res, 403, {
    error: actor ? 'Your account may not do that. Ask an owner.' : accounts.managed() ? 'Please sign in.' : !isLocal(req) ? 'This page only works on the laptop or its Wi-Fi.' : 'Wrong PIN.',
    signIn: !actor && accounts.managed(),
  });
  const setCookie = (req, res, key) => res.setHeader('set-cookie', `staff=${key || 'x'}; Path=/; Max-Age=${key ? KEEP_SIGNED_IN * 86400 : 0}; HttpOnly; SameSite=Strict${isLocal(req) && !req.socket.encrypted ? '' : '; Secure'}`);
  const seen = (req) => ({ ip: clientIp(req), agent: req.headers['user-agent'] || '' });
  const signedIn = (req, res, { key, person }) => { setCookie(req, res, key); return json(res, 200, { name: person.name, access: person.access }); };

  // A link to choose a password: by email when that works, and always to copy.
  const sendDoor = async (person, days, wording) => {
    const link = `${origin()}/welcome#door=${accounts.door(person.id, days)}`;
    if (!notify.hasEmail || !person.email) return { link, mailed: false };
    try {
      await notify.account(person.email, { brand: org.name, language: org.language, ...wording(link) });
      return { link, mailed: true };
    } catch (err) {
      console.error('[account] email failed:', err.message);
      return { link, mailed: false };
    }
  };
  const inviteWords = (link) => ({ subject: `Your account at ${org.name}`, lines: ['You have been added to the team. Choose your password here:', link, 'This link works once, for 7 days.'] });
  const forgotWords = (link) => ({ subject: 'Choose a new password', lines: ['Choose a new password here:', link, 'This link works once, for 1 day. If you did not ask for it, you can ignore this email.'] });

  // ---------------- signing in ----------------
  async function account(req, res, pathname) {
    const body = await readBody(req, 2048).then(JSON.parse).catch(() => null);
    if (!body || !sameOrigin(req)) return json(res, 400, { error: 'That request could not be read.' });
    if (pathname === '/api/me') {
      const actor = accounts.managed() ? actorOf(req) : null;
      return json(res, 200, { managed: accounts.managed(), me: actor && { id: actor.id, name: actor.name, access: actor.access }, mayCreate: !accounts.managed() && isThisMachine(req), email: !!notify.hasEmail });
    }
    if (pathname === '/api/logout') {
      const actor = accounts.managed() && actorOf(req);
      if (actor) { accounts.close(actor.keyHash); hub.kick(actor.id, actor.keyHash); note(req, actor, 'signed.out'); }
      setCookie(req, res, null);
      return json(res, 200, {});
    }
    if (!isPrivate(req)) return json(res, 403, { error: 'Passwords only work over a private (https) address. Open the https link instead.' });
    try {
      if (pathname === '/api/owner') {
        if (!isThisMachine(req)) return json(res, 403, { error: 'The owner account can only be created on the laptop that runs liveConnect.' });
        const made = await accounts.createOwner(body, seen(req));
        note(req, made.person, 'owner.created');
        hub.endDemo();
        return signedIn(req, res, made);
      }
      const email = String(body.email ?? '').trim().toLowerCase();
      if (!signInTries.allow(clientIp(req))) return json(res, 429, { error: 'Too many tries. Please wait a few minutes.' });
      if (pathname === '/api/login') {
        if (!accounts.managed()) return json(res, 403, { error: 'This company has no accounts yet.' });
        const made = nameTries.allow(email) ? await accounts.signIn(email, body.password, seen(req)) : null;
        if (!made) {
          note(req, null, 'signin.failed', { about: accounts.byEmail(email)?.name || '' }); // never what was typed: people type passwords in the wrong box
          return json(res, 403, { error: 'That email and password do not match.' });
        }
        note(req, made.person, 'signed.in');
        return signedIn(req, res, made);
      }
      if (pathname === '/api/forgot') {
        const person = accounts.byEmail(email);
        // Not awaited, and the same answer either way: nobody learns who has an account.
        if (person?.password && notify.hasEmail && mails.allow(email)) { note(req, null, 'password.forgot', { about: person.name }); sendDoor(person, 1, forgotWords); }
        return json(res, 200, {});
      }
      if (pathname === '/api/door') {
        if (!body.password) {
          const person = accounts.behind(body.key);
          return person ? json(res, 200, { name: person.name, email: person.email }) : json(res, 404, { error: 'This link was used already or is too old. Ask for a new one.' });
        }
        const made = await accounts.enter(body.key, body.password, seen(req));
        hub.kick(made.person.id);
        note(req, made.person, 'password.set');
        return signedIn(req, res, made);
      }
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
    return json(res, 404, { error: 'Not found' });
  }

  // ---------------- the team ----------------
  async function team(req, res) {
    const body = await readBody(req, 2048).then(JSON.parse).catch(() => null);
    const actor = actorOf(req, body?.pin);
    if (!atLeast(actor, 'manager')) return denied(req, res, actor);
    const answer = {};
    try {
      if (body.company) {
        if (!atLeast(actor, 'owner')) return denied(req, res, actor);
        chooseLanguage(body.company);
        note(req, actor, 'language.changed', { detail: body.company.language });
      }
      if (body.add) {
        const more = clean(body.add);
        accounts.freeEmail(more.email);
        if (body.add.access && body.add.access !== 'staff' && !atLeast(actor, 'owner')) return denied(req, res, actor);
        if (desk.team().some((p) => p.name.toLowerCase() === String(body.add.name ?? '').trim().toLowerCase()) && !actor.demo) throw new Error('Someone with that name is already in the list.');
        answer.id = desk.addPerson(body.add.name, body.add.step, more);
        note(req, actor, 'person.added', { about: desk.staff(answer.id).name });
        if (body.add.access) accounts.setAccess(actor, answer.id, body.add.access);
      }
      for (const id of [body.edit?.id, body.remove, body.invite, body.signOut].filter(Boolean)) {
        const target = desk.staff(String(id));
        if (!target) throw new Error('This person is not on the team any more.');
        if (!accounts.mayManage(actor, target) && target.id !== actor.id) return denied(req, res, actor);
      }
      if (body.edit) {
        const before = desk.staff(body.edit.id), more = clean(body.edit);
        accounts.freeEmail(more.email, before.id);
        if (before.password && !more.email) throw new Error('This person signs in with their email, so it cannot be empty.');
        // Checked first, so a refused change leaves nothing half done.
        if (body.edit.access && body.edit.access !== before.access && !atLeast(actor, 'owner')) return denied(req, res, actor);
        if (body.edit.access && body.edit.access !== 'owner') accounts.keepOneOwner(body.edit.access === before.access ? {} : before);
        desk.editPerson(before.id, { ...body.edit, ...more });
        const after = desk.staff(before.id);
        const changed = [['name', 'name'], ['job', 'role'], ['email', 'email'], ['step', 'team']].filter(([k]) => before[k] !== after[k]).map(([, n]) => n);
        if (changed.length) note(req, actor, 'person.changed', { about: after.name, detail: changed.join(', ') });
        // The new address could belong to someone else, so the old sign-ins end.
        if (before.password && before.email.toLowerCase() !== after.email.toLowerCase() && after.id !== actor.id) { accounts.closeAll(after.id); hub.kick(after.id); }
        if (body.edit.access && accounts.setAccess(actor, before.id, body.edit.access)) note(req, actor, 'access.changed', { about: after.name, detail: `${before.access} > ${body.edit.access}` });
      }
      if (body.remove) {
        const target = desk.staff(String(body.remove));
        if (target.id === actor.id) throw new Error('You cannot remove yourself.');
        accounts.keepOneOwner(target);
        desk.removePerson(target.id);
        if (desk.staff(target.id)) throw new Error('This person comes from the settings file. Create your owner account first.');
        accounts.closeAll(target.id);
        hub.kick(target.id);
        note(req, actor, 'person.removed', { about: target.name });
      }
      if (body.invite) {
        if (actor.demo) throw new Error('Create your owner account first.');
        const target = desk.staff(String(body.invite));
        if (!target.email) throw new Error('Add their email address first. It is how they sign in.');
        if (!mails.allow(target.id)) throw new Error('Too many emails. Please wait a few minutes.');
        Object.assign(answer, await sendDoor(target, 7, inviteWords), { who: target.name });
        note(req, actor, target.password ? 'password.link' : 'person.invited', { about: target.name });
      }
      if (body.signOut) {
        const target = desk.staff(String(body.signOut));
        accounts.closeAll(target.id);
        hub.kick(target.id);
        note(req, actor, 'signed.out.everywhere', { about: target.name });
      }
      return json(res, 200, { ...answer, staff: accounts.details(), steps: org.steps.map((s) => s.name), email: !!notify.hasEmail, company: { language: org.language, guests: org.guests } });
    } catch (err) {
      return json(res, 400, { error: err.message });
    }
  }

  // ---------------- overview, log, downloads ----------------
  function checklist() {
    const people = accounts.details();
    const [last] = backups.list();
    const host = origin() ? new URL(origin()).hostname : '';
    const tested = db.prepare("SELECT 1 FROM audit WHERE org_id = ? AND action = 'email.tested' LIMIT 1").get(org.id);
    const call = db.prepare("SELECT 1 FROM events WHERE org_id = ? AND type = 'session.ended' AND at > ? LIMIT 1").get(org.id, Date.now() - 7 * 86_400_000);
    return [
      ['team', people.filter((p) => p.account === 'active').length >= 2],
      ['phone', people.some((p) => p.phones)],
      ['call', !!call],
      ['email', !!notify.hasEmail && !!tested],
      ['address', isPublic && !host.endsWith('.trycloudflare.com')],
      ['relay', iceServers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)))],
      ['backup', !!last && Date.now() - last.at < 2 * 86_400_000],
    ].map(([id, ok]) => ({ id, ok }));
  }
  async function manage(req, res) {
    const body = await readBody(req, 2048).then(JSON.parse).catch(() => null);
    const actor = accounts.managed() ? actorOf(req) : null;
    if (!body || !atLeast(actor, 'manager')) return denied(req, res, actor);
    if (body.log) return json(res, 200, readLog(db, org, { kind: String(body.log.kind || 'all'), person: String(body.log.person || ''), before: body.log.before }));
    if (body.testEmail || body.backUp) {
      if (!atLeast(actor, 'owner')) return denied(req, res, actor);
      if (body.testEmail) {
        if (!notify.hasEmail) return json(res, 400, { error: 'Email is not set up yet. See "Email" in docs/GUIDE.md.' });
        if (!mails.allow('test')) return json(res, 429, { error: 'Too many emails. Please wait a few minutes.' });
        try {
          await notify.account(actor.email, { brand: org.name, language: org.language, subject: 'Your email works', lines: ['liveConnect can send emails from this address.'] });
        } catch (err) {
          console.error('[account] test email failed:', err.message);
          return json(res, 400, { error: 'The email could not be sent. Check the address and the app password in .env.' });
        }
        note(req, actor, 'email.tested');
      } else {
        backups.make();
        note(req, actor, 'backup.made');
      }
    }
    const rows = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE org_id = ?`).get(org.id).n;
    return json(res, 200, {
      today: activity(db, org, { days: 1 }).totals, online: hub.staff.size, checklist: checklist(), backups: backups.list(),
      counts: { requests: rows('requests'), conversations: db.prepare('SELECT COUNT(DISTINCT request_id) n FROM messages WHERE org_id = ?').get(org.id).n, followups: rows('followups'), log: rows('audit') },
      company: { name: org.name, language: org.language, guests: org.guests }, email: !!notify.hasEmail, steps: org.steps.map((s) => s.name),
    });
  }
  // Everything here leaves the building in one file, so only owners, and always logged.
  function download(req, res, pathname, query) {
    const actor = accounts.managed() ? actorOf(req) : null;
    if (!atLeast(actor, 'owner')) return denied(req, res, actor);
    const day = new Date().toISOString().slice(0, 10);
    if (pathname === '/api/export') {
      const what = query.get('what');
      if (!Object.hasOwn(EXPORTS, what)) return json(res, 404, { error: 'Not found' });
      note(req, actor, 'exported', { about: what });
      res.writeHead(200, { ...HEADERS, 'cache-control': 'no-store', 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="liveconnect-${what}-${day}.csv"` });
      return res.end(EXPORTS[what](db, org));
    }
    const file = backups.file(query.get('name'));
    if (!file) return json(res, 404, { error: 'Not found' });
    note(req, actor, 'backup.downloaded', { about: query.get('name') });
    res.writeHead(200, { ...HEADERS, 'cache-control': 'no-store', 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${query.get('name')}"` });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  const handler = async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x');
    if (req.method === 'POST' && ['/api/me', '/api/owner', '/api/login', '/api/logout', '/api/forgot', '/api/door'].includes(pathname)) return account(req, res, pathname);
    if (req.method === 'POST' && pathname === '/api/manage') return manage(req, res);
    if (req.method === 'GET' && ['/api/export', '/api/backup'].includes(pathname)) return download(req, res, pathname, searchParams);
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
    // The team: who is on it and what each may do.
    if (req.method === 'POST' && pathname === '/api/admin') return team(req, res);
    // The owner's overview. Managers and owners.
    if (req.method === 'POST' && pathname === '/api/activity') {
      const body = await readBody(req, 1024).then(JSON.parse).catch(() => null);
      const actor = actorOf(req, body?.pin);
      if (!atLeast(actor, 'manager')) return denied(req, res, actor);
      if (body.unblock) { desk.unblock(body.unblock); note(req, actor, 'customer.unblocked'); }
      return json(res, 200, { ...activity(db, org, { days: body.days === 7 ? 7 : 1 }), blocks: desk.blocks() });
    }
    // Every conversation and what can be learned from them. Managers and owners.
    if (req.method === 'POST' && pathname === '/api/insights') {
      const body = await readBody(req, 32 * 1024).then(JSON.parse).catch(() => null);
      const actor = actorOf(req, body?.pin);
      // With the demo PIN only on the laptop itself: everyone on the Wi-Fi could guess it.
      if (actor?.demo && !isThisMachine(req)) return json(res, 403, { error: 'Conversations only open on the laptop that runs liveConnect.' });
      if (!atLeast(actor, 'manager')) return denied(req, res, actor);
      const zone = String(body.zone || 'UTC');
      const [from, who] = body.example ? Object.values(example ??= exampleDb(org, zone)) : [db, org];
      if (body.open) {
        const found = conversation(from, who, body.open);
        // Reading somebody's words leaves a trace. The AI reading them all is one line, not hundreds.
        if (found && !body.example && !body.quiet) note(req, actor, 'conversation.read', { about: found.id });
        return found ? json(res, 200, found) : json(res, 404, { error: 'Not found' });
      }
      if (!body.example) {
        if (body.remove) {
          if (!atLeast(actor, 'owner')) return denied(req, res, actor);
          removeConversation(db, org, body.remove);
          note(req, actor, 'conversation.deleted', { about: body.remove });
        }
        if (body.reading) note(req, actor, 'conversations.ai', { detail: String(Number(body.reading) || 0) });
        if (body.note) saveNote(db, org, body.note);
        if (body.story) saveStory(db, org, body.story);
        if (body.note || body.story) return json(res, 200, {});
      }
      return json(res, 200, { ...insights(from, who, { period: String(body.period || '30'), zone, find: body.find || '' }), mayDelete: atLeast(actor, 'owner') });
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
    db, desk, hub, issuedKeys, accounts, backups,
    // For an owner who forgot the password and has no email set up.
    ownerLink() {
      const owner = db.prepare("SELECT * FROM staff WHERE org_id = ? AND active = 1 AND access = 'owner' AND password IS NOT NULL ORDER BY rowid").get(org.id);
      return owner && { name: owner.name, path: `/welcome#door=${accounts.door(owner.id, 1)}` };
    },
    server: servers[0],
    secureServer: servers[1] || null,
    setCustomerUrl(url, { online = false, note = '' } = {}) { customerUrl = url; isPublic = online; linkNote = note; },
    async close() {
      hub.close();
      clearInterval(backupTimer);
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
