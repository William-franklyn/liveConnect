import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { openDb, syncStaff, checkOrg, everyone, hash } from '../server/db.js';
import { Desk } from '../server/desk.js';
import { maskCards, clientIp, pinOk } from '../server/safety.js';
import { findTailscale } from '../server/tailscale.js';
import { linkState } from '../server/reach.js';
import { activity } from '../server/activity.js';
import { cleanSubscription } from '../server/push.js';
import { summarize } from '../server/report.js';
import { createNotifier, emailText, laterText, slackMessage } from '../server/notify.js';
import { COMPLETE, wordsFor } from '../server/words.js';

const load = (name) => JSON.parse(fs.readFileSync(new URL(`../config/${name}.json`, import.meta.url)));
const hotel = load('hotel');
// A small two-step chain keeps most tests short.
const org = { ...hotel, waitSeconds: 0, steps: [
  { name: 'Main', seconds: 30, people: [{ id: 'desk1', name: 'Front Desk 1' }, { id: 'desk2', name: 'Front Desk 2' }] },
  { name: 'Backup', seconds: 60, mustAgree: true, people: [{ id: 'backup1', name: 'Backup 1' }] },
] };
const ask = { category: 'room', description: 'No hot water', name: 'Asha', bookingRef: 'B-1' };

// ---------------- rules, with a pretend clock ----------------
function rules(online = ['desk1', 'desk2', 'backup1']) {
  const db = openDb(':memory:');
  syncStaff(db, org);
  const on = new Set(online);
  const desk = new Desk(db, org, { isOnline: (id) => on.has(id) });
  for (const s of everyone(org)) desk.setStatus(s.id, 'available');
  desk.setOptIn('backup1', true);
  return { db, desk, on, state: (id) => { const r = desk.request(id); return `${r.state}/${r.step}`; } };
}
const count = (db, type) => db.prepare('SELECT COUNT(*) n FROM events WHERE type = ?').get(type).n;

test('only one person can own a request', () => {
  const { desk, db } = rules();
  const { id } = desk.create(ask);
  assert.deepEqual([desk.accept(id, 'desk1'), desk.accept(id, 'desk2')], [true, false]);
  assert.equal(desk.request(id).assigned_to, 'desk1');
  assert.equal(count(db, 'request.accepted'), 1);
});

test('one person cannot hold two requests, even at database level', () => {
  const { desk, db } = rules();
  const a = desk.create(ask).id, b = desk.create(ask).id;
  desk.accept(a, 'desk1');
  assert.equal(desk.accept(b, 'desk1'), false);
  assert.throws(() => db.prepare("UPDATE requests SET state='accepted', assigned_to='desk1' WHERE id=?").run(b), /UNIQUE/);
});

test('escalates to backup once, then is honest that nobody answered', () => {
  const { desk, db, state } = rules();
  const t = Date.now();
  const { id } = desk.create(ask, t);
  assert.equal(desk.accept(id, 'backup1'), false, 'backup cannot jump in early');
  desk.route(t + 29_000);
  assert.equal(state(id), 'routing/0');
  desk.route(t + 30_000); desk.route(t + 30_000); desk.route(t + 31_000);
  assert.equal(state(id), 'routing/1');
  assert.equal(count(db, 'step.missed'), 1);
  desk.route(t + 91_000);
  assert.equal(state(id), 'unavailable/1');
  assert.equal(desk.retry(id), true);
  assert.equal(state(id), 'routing/0');
});

test('escalates at once when the whole main team declines or is offline', () => {
  const a = rules();
  const { id } = a.desk.create(ask);
  a.desk.decline(id, 'desk1');
  assert.equal(a.state(id), 'routing/0');
  a.desk.decline(id, 'desk2');
  assert.equal(a.state(id), 'routing/1');
  a.desk.decline(id, 'backup1');
  assert.equal(a.state(id), 'unavailable/1');
  const b = rules(['backup1']);
  assert.equal(b.state(b.desk.create(ask).id), 'routing/1');
});

test('backup staff who did not opt in are never asked', () => {
  const { desk, state } = rules(['backup1']);
  desk.setOptIn('backup1', false);
  assert.equal(state(desk.create(ask).id), 'unavailable/1');
});

// ---------------- the real settings files ----------------
function chain(settings, online = everyone(settings).map((s) => s.id)) {
  const db = openDb(':memory:');
  syncStaff(db, settings);
  const on = new Set(online);
  const desk = new Desk(db, settings, { isOnline: (id) => on.has(id) });
  for (const id of on) { desk.setStatus(id, 'available'); desk.setOptIn(id, true); }
  const asked = () => new Set(db.prepare('SELECT staff_id FROM offers').all().map((r) => r.staff_id));
  return { db, desk, asked };
}

test('hotel: five people are asked in order and the manager is last', () => {
  const { db, desk, asked } = chain(hotel);
  const order = ['desk1', 'concierge', 'guest', 'backup1', 'manager'];
  let t = Date.now();
  const { id } = desk.create(ask, t);
  order.forEach((_, i) => {
    assert.deepEqual([...asked()].sort(), order.slice(0, i + 1).sort());
    if (i < 4) desk.route((t += hotel.steps[i].seconds * 1000));
  });
  assert.deepEqual(desk.trail(desk.request(id)).map((s) => s.missed), ['no_answer', 'no_answer', 'no_answer', 'no_answer', null]);
  assert.equal(desk.accept(id, 'desk1', t), true, 'earlier people can still help');
  assert.equal(summarize(db, hotel.id).reachedTheLastStep, 1);
});

test('empty steps are skipped at once, and the reasons are fair', () => {
  const { desk } = chain(hotel, ['desk1', 'concierge', 'manager']);
  const t = Date.now();
  desk.accept(desk.create(ask, t).id, 'desk1', t); // the front desk is now busy
  const { id } = desk.create(ask, t);
  desk.route(t + 20_000);
  desk.decline(id, 'concierge', t + 21_000);
  const req = desk.request(id);
  assert.equal(req.step, 4);
  assert.deepEqual(desk.trail(req).map((s) => s.missed), ['busy', 'declined', 'offline', 'offline', null]);
});

test('if the manager is away too, we never say the manager is being asked', () => {
  const { desk } = chain(hotel, ['desk1']);
  const t = Date.now();
  const { id } = desk.create(ask, t);
  desk.route(t + 20_000);
  assert.ok(!desk.trail(desk.request(id)).some((s) => s.now));
  assert.equal(desk.accept(id, 'desk1', t + 25_000), true);
});

test('any company: the default demo works with no hotel words in it', () => {
  const demo = load('demo');
  assert.ok(!/hotel|guest|concierge|room|booking|front desk/i.test(JSON.stringify(demo)));
  const { desk, asked } = chain(demo);
  const t = Date.now();
  desk.create({ category: 'account' }, t);
  assert.deepEqual([...asked()].sort(), ['support1', 'support2'], 'the whole first team at once');
  desk.route(t + 20_000);
  assert.ok(asked().has('senior1'));
});

test('settings mistakes are explained', () => {
  const bad = (steps) => () => checkOrg({ ...hotel, steps });
  assert.throws(bad([]), /at least one step/);
  assert.throws(bad([{ name: 'A', seconds: 0, people: [] }]), /"seconds"/);
  assert.throws(bad([hotel.steps[0], hotel.steps[0]]), /used twice/);
});

test('a database from the previous version is upgraded, not lost', async (t) => {
  const file = `${fs.mkdtempSync(`${os.tmpdir()}/lc-`)}/old.db`;
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE staff (org_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('primary','backup')),
      categories TEXT NOT NULL DEFAULT '[]', key_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'away', opted_in INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (org_id, id));
    CREATE TABLE requests (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, customer_name TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL,
      booking_ref TEXT NOT NULL, state TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'primary', tier_deadline INTEGER, assigned_to TEXT, resolved INTEGER, created_at INTEGER NOT NULL, accepted_at INTEGER, ended_at INTEGER);
    INSERT INTO staff (org_id, id, name, role, key_hash) VALUES ('demo-hotel','desk1','Old','primary','${hash('my-key')}');
    INSERT INTO requests VALUES ('r1','demo-hotel','h','Asha','room','','','completed','backup',NULL,'desk1',1,1,2,3);`);
  old.close();
  for (let i = 0; i < 2; i++) { // opening it twice must be fine
    const db = openDb(file);
    syncStaff(db, hotel);
    const desk = new Desk(db, hotel);
    assert.equal(desk.staffByKey('my-key').name, hotel.steps[0].people[0].name);
    assert.equal(desk.request('r1').customer_name, 'Asha');
    db.close();
  }
});

test('a busy team keeps the customer waiting instead of giving up', () => {
  const { desk, state } = rules(['desk1']);
  desk.accept(desk.create(ask).id, 'desk1');
  const { id } = desk.create(ask);
  assert.equal(state(id), 'routing/0');
  assert.equal(desk.availability(), 'busy');
});

test('availability tells the truth', () => {
  const { desk, on } = rules();
  assert.equal(desk.availability(), 'now');
  on.delete('desk1'); on.delete('desk2');
  assert.equal(desk.availability(), 'backup');
  desk.setStatus('backup1', 'away');
  assert.equal(desk.availability(), 'none');
});

test('staff only get categories they cover', () => {
  const { desk, db } = rules();
  db.prepare(`UPDATE staff SET categories='["transport"]' WHERE id='desk1'`).run();
  const { id } = desk.create(ask);
  assert.equal(desk.accept(id, 'desk1'), false);
  assert.equal(desk.accept(id, 'desk2'), true);
});

test('a second company cannot see or touch the first one', () => {
  const { db, desk } = rules();
  const other = { ...org, id: 'other' };
  syncStaff(db, other);
  const spy = new Desk(db, other, { isOnline: () => true });
  spy.setStatus('desk1', 'available');
  const { id, token } = desk.create(ask);
  assert.equal(spy.request(id), undefined);
  assert.equal(spy.requestByToken(token), undefined);
  assert.equal(spy.accept(id, 'desk1'), false);
  assert.equal(spy.finish(id, { by: 'x' }), false);
  assert.equal(summarize(db, 'other').requests, 0);
});

test('card numbers are hidden, other numbers are not', () => {
  assert.equal(maskCards('card 4242 4242 4242 4242 ok'), 'card [card number removed] ok');
  assert.equal(maskCards('call +255 777 123 456'), 'call +255 777 123 456');
});

test('a fake Cloudflare header is ignored unless it came through the tunnel', () => {
  const req = (remoteAddress) => ({ socket: { remoteAddress }, headers: { 'cf-connecting-ip': '9.9.9.9' } });
  assert.equal(clientIp(req('192.168.1.5')), '192.168.1.5');
  assert.equal(clientIp(req('::ffff:127.0.0.1')), '9.9.9.9');
});

// ---------------- the running server, over real sockets ----------------
async function start(t, opts = {}) {
  const app = createApp({ pusher: opts.pusher, notify: opts.notify, org: { ...org, ...opts.org }, dbFile: ':memory:', timing: { tickMs: 20, customerGraceMs: 150, waitGraceMs: 150, staffGraceMs: 150, returnMs: 0, ...opts.timing } });
  await once(app.server.listen(0), 'listening');
  t.after(() => app.close());
  const base = `localhost:${app.server.address().port}`;
  const socket = async (hello) => {
    const ws = new WebSocket(`ws://${base}/ws`);
    ws.got = [];
    ws.on('message', (m) => ws.got.push(JSON.parse(m)));
    ws.tell = (m) => ws.send(JSON.stringify(m));
    ws.until = async (check, ms = 2000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
        const hit = ws.got.findLast(check);
        if (hit) return hit;
      }
      throw new Error(`never arrived: ${check}\nlast: ${JSON.stringify(ws.got.at(-1))}`);
    };
    await once(ws, 'open');
    ws.tell(hello);
    return ws;
  };
  const { terms } = await (await fetch(`http://${base}/api/config`)).json();
  const post = (body) => fetch(`http://${base}/api/requests`, { method: 'POST', body: JSON.stringify({ agreed: terms, ...body }) });
  const staff = async (id) => {
    const key = app.issuedKeys.find((k) => k.id === id)?.key;
    const ws = await socket(key ? { staffKey: key } : { staffId: id, pin: '0000' });
    ws.tell({ type: 'status', status: 'available' });
    await ws.until((m) => m.me?.status === 'available');
    return ws;
  };
  const customer = async () => {
    const { id, token } = await (await post(ask)).json();
    return Object.assign(await socket({ requestToken: token }), { id, token });
  };
  return { app, base, socket, post, staff, customer, terms };
}

test('full journey: two accept together, one wins, private chat, end', async (t) => {
  const { app, staff, customer } = await start(t);
  const [a, b] = [await staff('desk1'), await staff('desk2')];
  const c = await customer();
  const offer = (await a.until((m) => m.offers?.length)).offers[0];
  assert.deepEqual(Object.keys(offer).sort(), ['category', 'id', 'trail', 'waitedMs'], 'no customer details before accepting');
  await b.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  b.tell({ type: 'accept', id: c.id });
  const seen = await c.until((m) => m.state === 'accepted');
  const [winner, loser] = seen.helper === 'Front Desk 1' ? [a, b] : [b, a];
  await loser.until((m) => m.type === 'notice');
  assert.equal((await winner.until((m) => m.session)).session.description, 'No hot water');

  c.tell({ type: 'ready' });
  await winner.until((m) => m.type === 'peer_ready');
  assert.equal(app.desk.request(c.id).state, 'active');
  c.tell({ type: 'chat', text: 'my card is 4242424242424242' });
  assert.match((await winner.until((m) => m.type === 'chat')).text, /removed/);
  loser.tell({ type: 'chat', text: 'intruder' });
  loser.tell({ type: 'signal', data: {} });
  loser.tell({ type: 'end', resolved: true });
  winner.tell({ type: 'chat', text: 'On my way' });
  await c.until((m) => m.text === 'On my way');
  assert.ok(!c.got.some((m) => m.text === 'intruder' || m.type === 'signal'));
  assert.ok(!loser.got.some((m) => m.session || m.type === 'chat'));
  winner.tell({ type: 'end', resolved: true });
  await c.until((m) => m.state === 'completed');
  assert.equal(summarize(app.db, org.id).markedResolved, 1);
});

test('the clock escalates by itself and backup can rescue the request', async (t) => {
  const { app, staff, customer } = await start(t, { org: { steps: [{ ...org.steps[0], seconds: 0.2 }, org.steps[1]] } });
  await staff('desk1');
  const b = await staff('backup1');
  b.tell({ type: 'opt_in', yes: true });
  await b.until((m) => m.me?.optedIn);
  const c = await customer();
  await b.until((m) => m.offers?.[0]?.trail[0]?.missed === 'no_answer');
  b.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.helper === 'Backup 1');
  assert.equal(summarize(app.db, org.id).rescuedByALaterStep, 1);
});

test('staff vanish: customer goes to someone else. Brief drop: session is kept', async (t) => {
  const { app, socket, staff, customer } = await start(t);
  const a = await staff('desk1');
  const c = await customer();
  await a.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.state === 'accepted');
  a.terminate();
  await c.until((m) => m.helperOnline === false);
  const a2 = await socket({ staffKey: app.issuedKeys[0].key });
  await a2.until((m) => m.session?.id === c.id);
  const b = await staff('desk2');
  a2.terminate();
  await b.until((m) => m.offers?.length);
  b.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.helper === 'Front Desk 2');
});

test('a blink in the Wi-Fi does not make a waiting customer lose the team', async (t) => {
  const { app, socket, staff, customer } = await start(t, { timing: { returnMs: 300 } });
  const a = await staff('desk1');
  const c = await customer();
  await a.until((m) => m.offers?.length);
  a.terminate();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(app.desk.request(c.id).step, 0);
  const a2 = await socket({ staffKey: app.issuedKeys[0].key });
  await a2.until((m) => m.offers?.length);
  a2.terminate();
  await c.until((m) => m.state === 'unavailable');
});

test('customer closes the page: the request does not hang around', async (t) => {
  const { app, staff, customer } = await start(t);
  await staff('desk1');
  const c = await customer();
  c.terminate();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(app.desk.request(c.id).state, 'cancelled');
});

test('strangers are refused and repeat requests are limited', async (t) => {
  const { base, socket, post } = await start(t);
  for (const hello of [{}, { staffKey: 'guess' }, { requestToken: 'guess' }, null, 7]) {
    const [code] = await once(await socket(hello), 'close');
    assert.equal(code, 4003);
  }
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await post(ask)).status);
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429]);
  for (const p of ['/../package.json', '/%2e%2e/data/liveconnect.db', '/server.js', '/config/hotel.json']) {
    assert.equal((await fetch(`http://${base}${p}`)).status, 404);
  }
});

test('admin PIN opens the dashboard locally, never through the public link', async (t) => {
  const { base, socket } = await start(t);
  const login = (pin, headers = {}) => fetch(`http://${base}/api/admin`, { method: 'POST', headers, body: JSON.stringify({ pin }) });
  assert.equal((await (await login('0000')).json()).staff.length, 3);
  assert.equal((await login('1234')).status, 403);
  assert.equal((await login('0000', { 'cf-connecting-ip': '9.9.9.9' })).status, 403);
  assert.equal((await login('0000', { origin: 'https://evil.test' })).status, 403);
  const me = await socket({ pin: '0000', staffId: 'desk1' });
  assert.equal((await me.until((m) => m.me)).me.name, 'Front Desk 1');
  assert.equal((await once(await socket({ pin: '1234', staffId: 'desk1' }), 'close'))[0], 4003);
  const remote = new WebSocket(`ws://${base}/ws`, { headers: { 'cf-connecting-ip': '9.9.9.9' } });
  await once(remote, 'open');
  remote.send(JSON.stringify({ pin: '0000', staffId: 'desk1' }));
  assert.equal((await once(remote, 'close'))[0], 4003);
});

test('the QR code appears once the customer address is known', async (t) => {
  const { app, base } = await start(t);
  assert.equal((await fetch(`http://${base}/qr.svg`)).status, 404);
  app.setCustomerUrl('https://example.test/help');
  assert.match(await (await fetch(`http://${base}/qr.svg`)).text(), /<svg/);
});

test('all ten city photos exist in both sizes', async (t) => {
  const { base } = await start(t);
  const list = fs.readFileSync(new URL('../public/backdrop.js', import.meta.url), 'utf8').match(/CITIES = (.*);/)[1].match(/[a-z-]+/g);
  assert.equal(list.length, 10);
  for (const city of list) for (const size of ['', '-phone']) {
    const res = await fetch(`http://${base}/cities/${city}${size}.webp`);
    assert.equal(res.headers.get('content-type'), 'image/webp');
  }
});

test('bad input is refused cleanly', async (t) => {
  const { base, post } = await start(t);
  assert.equal((await post({ category: 'constructor' })).status, 400);
  assert.equal((await post(null)).status, 400);
  assert.equal((await fetch(`http://${base}/api/requests`, { method: 'POST', body: 'x'.repeat(20000) })).status, 400);
});

// ---------------- escalation ----------------
const helpers = { escalation: { seconds: 60, people: [{ name: 'Muhammad Hassan', label: 'Technical', email: 'm@example.test' }, { name: 'Yusuf Ali', label: 'Accounts', email: 'y@example.test' }, { name: 'Fatma Omar', label: 'Security' }] } };

async function inCall(t, opts = {}) {
  const mails = [], slacks = [];
  const notify = { hasEmail: true, hasSlack: true, email: async (to, i) => { if (to.startsWith('y')) throw new Error('mailbox full'); mails.push({ to, ...i }); }, slack: async (i) => { slacks.push(i); } };
  const s = await start(t, { org: { ...helpers, ...opts.org }, notify, timing: opts.timing });
  s.app.setCustomerUrl('https://live.test/help');
  const a = await s.staff('desk1');
  const c = await s.customer();
  await a.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.state === 'accepted');
  c.tell({ type: 'chat', text: 'I cannot log in' });
  await a.until((m) => m.text === 'I cannot log in');
  a.tell({ type: 'chat', text: 'Let me check' });
  await c.until((m) => m.text === 'Let me check');
  const token = (link) => link.split('#invite=')[1];
  const ask = async (extra = {}) => { a.tell({ type: 'escalate', note: 'SECRET NOTE card 4242424242424242', to: ['ask-muhammad hassan', 'ask-yusuf ali', 'ask-fatma omar'], slack: true, ...extra }); return (await a.until((m) => m.session?.escalation?.invites.every((i) => i.delivery !== 'sending'))).session.escalation; };
  return { ...s, a, c, mails, slacks, token, ask };
}

test('escalation: links go out, the first one in wins, and the call is handed over with its chat', async (t) => {
  const { app, socket, a, c, mails, slacks, token, ask } = await inCall(t);
  const esc = await ask();
  assert.deepEqual(esc.invites.map((i) => [i.name, i.delivery]), [['Muhammad Hassan', 'sent'], ['Yusuf Ali', 'failed'], ['Fatma Omar', 'copy'], ['Slack', 'sent']]);
  assert.match(mails[0].link, /^https:\/\/live\.test\/join#invite=.{30,}$/);
  assert.match(mails[0].note, /card number removed/);
  assert.ok(!JSON.stringify([mails, slacks]).includes('Asha'), 'no customer name leaves the system');

  const m = await socket({ invite: token(mails[0].link) });
  const x = await socket({ invite: token(slacks[0].link) });
  const seen = await m.until((v) => v.state === 'open');
  assert.equal(seen.chat.length, 0, 'no chat before joining');
  assert.equal((await x.until((v) => v.state === 'open')).needsName, true);
  assert.equal(app.desk.escalation(c.id).state, 'open', 'only opening a link does not use it up');
  x.tell({ type: 'join', name: ' ' });
  m.tell({ type: 'join' });
  await m.until((v) => v.state === 'ready');
  x.tell({ type: 'join', name: 'Omar' });
  assert.deepEqual((await m.until((v) => v.state === 'ready')).chat.map((h) => h.text), ['I cannot log in', 'Let me check']);
  await x.until((v) => v.state === 'taken');
  await a.until((v) => v.session?.escalation?.helper === 'Muhammad Hassan');
  assert.ok(!JSON.stringify(c.got).includes('Muhammad'), 'the customer knows nothing yet');

  // In the waiting room they are not part of the call.
  m.tell({ type: 'chat', text: 'too early' }); m.tell({ type: 'end', resolved: true }); m.tell({ type: 'signal', data: {} });
  a.tell({ type: 'chat', text: 'One moment' });
  await c.until((v) => v.text === 'One moment');
  assert.ok(!m.got.some((v) => v.type === 'chat') && !c.got.some((v) => v.text === 'too early' || v.type === 'signal'));

  a.tell({ type: 'hand_over' });
  await a.until((v) => v.type === 'toast');
  await a.until((v) => v.session === null);
  assert.equal((await c.until((v) => v.helper === 'Muhammad Hassan')).state, 'accepted');
  await m.until((v) => v.state === 'yours');
  const m2 = await socket({ invite: token(mails[0].link) });
  assert.match((await m2.until((v) => v.session)).session.handover.note, /SECRET NOTE/);
  const old = (await m2.until((v) => v.type === 'history')).items;
  assert.deepEqual(old.map((h) => [h.mine, h.name]), [[false, null], [true, 'Front Desk 1'], [true, 'Front Desk 1']]);
  m2.tell({ type: 'chat', text: 'Hi, I can fix that' });
  await c.until((v) => v.text === 'Hi, I can fix that');
  a.tell({ type: 'chat', text: 'still here?' });
  m2.tell({ type: 'end', resolved: true });
  await c.until((v) => v.state === 'completed');
  assert.ok(!c.got.some((v) => v.text === 'still here?'), 'the first person is out of the call');
  assert.ok(!JSON.stringify(c.got).includes('SECRET'), 'the note never reaches the customer');
  const again = await socket({ invite: token(mails[0].link) });
  await again.until((v) => v.state === 'over');
  assert.equal(summarize(app.db, org.id).handedToASpecialist, 1);
  assert.equal(app.desk.availability(), 'now', 'the first person is free again');
});

test('escalation: leaving the waiting room lets someone else in, and hanging up ends it for all', async (t) => {
  const { app, socket, a, c, mails, slacks, token, ask } = await inCall(t);
  await ask();
  const m = await socket({ invite: token(mails[0].link) });
  m.tell({ type: 'join' });
  await m.until((v) => v.state === 'ready');
  m.terminate();
  while (app.desk.escalation(c.id).state !== 'open') await new Promise((r) => setTimeout(r, 20));
  const x = await socket({ invite: token(slacks[0].link) });
  x.tell({ type: 'join', name: 'Omar' });
  await a.until((v) => v.session?.escalation?.helper === 'Omar');
  c.tell({ type: 'leave' });
  await x.until((v) => v.state === 'over');
  assert.equal(x.got.at(-1).note, '', 'the note is gone once it is over');
});

test('escalation: expires, can be cancelled, and refuses nonsense', async (t) => {
  const { app, socket, a, c, mails, token, ask } = await inCall(t, { org: { escalation: { ...helpers.escalation, seconds: 0.3 } } });
  for (const bad of [{ note: '' }, { note: 'x', to: [] }, { note: 'x', to: ['nobody'] }, { note: 'x', to: 'all' }]) a.tell({ type: 'escalate', to: ['ask-muhammad hassan'], ...bad });
  await a.until((v) => v.type === 'notice');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(app.desk.escalation(c.id), undefined);
  assert.equal(mails.length, 0);
  await ask({ slack: false });
  await a.until((v) => /in time/.test(v.text));
  const late = await socket({ invite: token(mails[0].link) });
  await late.until((v) => v.state === 'over');
  late.tell({ type: 'join' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(late.got.at(-1).state, 'over');
  assert.equal((await once(await socket({ invite: 'guess' }), 'close'))[0], 4003);
});

test('escalation: a person who joined by link cannot sign in as staff afterwards', async (t) => {
  const { app, socket, mails, token, ask } = await inCall(t);
  await ask();
  const m = await socket({ invite: token(mails[0].link) });
  m.tell({ type: 'join' });
  await m.until((v) => v.state === 'ready');
  const id = app.db.prepare('SELECT id FROM staff WHERE step = 1000').get().id;
  assert.equal((await once(await socket({ pin: '0000', staffId: id }), 'close'))[0], 4003);
});

test('messages: Slack text cannot create mentions, and nothing personal is included', () => {
  const m = slackMessage({ from: 'Amina', category: 'Login', note: '<!channel> & <http://evil.test|click>', link: 'https://l.test/join#invite=a', minutes: 5 });
  assert.ok(!JSON.stringify(m).includes('<!channel>') && !JSON.stringify(m).includes('<http'));
  assert.equal(m.blocks[1].elements[0].url, 'https://l.test/join#invite=a');
  assert.match(emailText({ from: 'Amina', category: 'Login', note: 'n', link: 'https://l.test/x', minutes: 5 }), /https:\/\/l\.test\/x/);
  assert.deepEqual([createNotifier({}).hasEmail, createNotifier({ SLACK_WEBHOOK_URL: 'https://evil.test' }).hasSlack], [false, false]);
});

// ---------------- alerts on phones ----------------
const SUB = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } };

async function withPhone(t, { result = async () => 'sent' } = {}) {
  const alerts = [];
  const pusher = { publicKey: 'test', send: async (sub, message) => { alerts.push(message); return result(); } };
  const s = await start(t, { pusher, timing: { ringMs: 60, testMs: 5 } });
  const laptop = await s.staff('desk1');
  laptop.tell({ type: 'phone_code' });
  const { code } = await laptop.until((m) => m.type === 'phone_code');
  const connect = (c) => fetch(`http://${s.base}/api/phone`, { method: 'POST', body: JSON.stringify({ code: c }) });
  const { key } = await (await connect(code)).json();
  const phone = await s.socket({ staffKey: key });
  await phone.until((m) => m.me?.thisPhone === 'quiet');
  phone.tell({ type: 'phone_push', subscription: SUB });
  await phone.until((m) => m.me?.thisPhone === 'alerts');
  return { ...s, alerts, laptop, phone, key, code, connect };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('phone: a closed app keeps ringing until someone accepts, and opening it lets them accept', async (t) => {
  const { app, base, socket, phone, alerts, key, customer } = await withPhone(t);
  phone.terminate();
  await wait(50);
  assert.equal(app.desk.availability(), 'phone', 'we never claim a person is here when only a phone is');
  const c = await customer();
  await wait(400);
  assert.ok(alerts.length >= 5, `rang ${alerts.length} times`);
  assert.equal(alerts[0].body, 'A problem with my room. Tap to answer.');
  assert.ok(!JSON.stringify(alerts).includes('Asha') && !JSON.stringify(alerts).includes('hot water'), 'locked screens show only the topic');
  const back = await socket({ staffKey: key });
  await back.until((m) => m.offers?.length);
  back.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.helper === 'Front Desk 1');
  const rang = alerts.length;
  await wait(250);
  assert.equal(alerts.length, rang, 'silent the moment someone accepts');
  assert.ok(base);
});

test('phone: switching off stops alerts, and a removed app is forgotten', async (t) => {
  const { app, phone, alerts, customer } = await withPhone(t, { result: async () => 'gone' });
  phone.tell({ type: 'status', status: 'away' });
  await phone.until((m) => m.me?.status === 'away');
  await customer();
  await wait(80);
  assert.equal(alerts.length, 0);
  phone.tell({ type: 'phone_test' });
  await wait(80);
  assert.equal(phone.got.at(-1).me.thisPhone, 'quiet');
  assert.equal(app.desk.ringable('desk1').length, 0);
});

test('phone: a code works once, guesses are limited, and a disconnected phone is locked out', async (t) => {
  const { socket, phone, key, code, connect } = await withPhone(t);
  assert.equal((await connect(code)).status, 403, 'used already');
  phone.tell({ type: 'phone_remove' });
  await wait(30);
  assert.equal((await once(await socket({ staffKey: key }), 'close'))[0], 4003);
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push((await connect('000001')).status);
  assert.equal(answers.at(-1), 429);
});

test('phone: alerts are only ever sent to real delivery services', () => {
  assert.ok(cleanSubscription(SUB));
  for (const endpoint of ['http://web.push.apple.com/a', 'https://localhost/a', 'https://evil.test/push.apple.com', 'https://push.apple.com.evil.test/', 'https://notpush.apple.com/', 'https://web.push.apple.com:8080/', 'nonsense']) assert.equal(cleanSubscription({ ...SUB, endpoint }), null, endpoint);
  assert.equal(cleanSubscription({ endpoint: SUB.endpoint }), null);
});

test('the admin PIN never works through a public address, whichever program provides it', () => {
  const req = (host, headers = {}) => ({ headers: { host, ...headers } });
  for (const host of ['localhost:8080', '192.168.1.5:8443', '[::1]:8080']) assert.equal(pinOk(req(host), '0000'), true, host);
  for (const r of [req('my-laptop.name.ts.net'), req('a.trycloudflare.com'), req('localhost:8080', { 'x-forwarded-for': '1.2.3.4' }), req('localhost:8080', { 'tailscale-funnel-request': '?1' }), req(undefined)]) assert.equal(pinOk(r, '0000'), false);
});

test('public link: shown only once it exists, and a Wi-Fi that hides it is noticed', async () => {
  const sleep = async () => {};
  let asked = 0;
  const later = async () => ++asked > 3;
  let localAsked = 0;
  assert.equal(await linkState('a.test', { sleep, exists: later, local: async () => { localAsked++; assert.ok(asked > 3, 'the router is not asked too early'); } }), 'ready');
  assert.equal(localAsked, 1);
  assert.equal(await linkState('a.test', { sleep, exists: async () => true, local: async () => { throw new Error('ENOTFOUND'); } }), 'blocked');
  assert.equal(await linkState('a.test', { sleep, exists: async () => { throw new Error('offline'); }, local: async () => {} }), 'unknown');
});

test('permanent address: used only when Tailscale is there and signed in', async () => {
  const says = (state) => async (file) => { if (file !== 'tailscale') throw new Error('missing'); return JSON.stringify({ BackendState: state }); };
  assert.equal(await findTailscale(says('Running')), 'tailscale');
  assert.equal(await findTailscale(says('NeedsLogin')), null);
  assert.equal(await findTailscale(async () => { throw new Error('missing'); }), null);
});

test('sign-in list: a typed name joins a team, survives a restart, is not doubled, and can be removed', () => {
  const { db, desk } = rules(['desk1']);
  const id = desk.addPerson('  Hassan ', 0);
  assert.equal(desk.addPerson('hassan', 1), id, 'the same name is the same person');
  assert.throws(() => desk.addPerson(' ', 0), /Type a name/);
  assert.throws(() => desk.addPerson('X', 9), /team/);
  syncStaff(db, org);
  assert.ok(desk.team().some((s) => s.name === 'Hassan' && s.added));
  desk.isOnline = () => true;
  desk.setStatus(id, 'available');
  const { id: req } = desk.create(ask);
  assert.equal(desk.accept(req, id), true, 'they can really answer');
  assert.throws(() => desk.removePerson(id), /with a customer/);
  desk.finish(req, { by: 'staff', resolved: true });
  desk.removePerson(id);
  desk.removePerson('desk1');
  assert.deepEqual(desk.team().map((s) => s.id), ['desk1', 'desk2', 'backup1']);
});

test('phone: ringing stops on decline, and when the customer gives up', async (t) => {
  const { phone, alerts, customer } = await withPhone(t);
  const c = await customer();
  await phone.until((m) => m.offers?.length);
  phone.tell({ type: 'decline', id: c.id });
  await wait(60);
  const rang = alerts.length;
  await wait(250);
  assert.equal(alerts.length, rang);
  const d = await customer();
  await wait(150);
  d.tell({ type: 'leave' });
  await wait(60);
  const after = alerts.length;
  assert.ok(after > rang);
  await wait(250);
  assert.equal(alerts.length, after);
});

test('activity: shows how long each ring took, who answered, and flags the slow and missed ones', () => {
  const { db, desk } = rules();
  const t = Date.now() - 600_000;
  const first = desk.create({ ...ask, name: 'Asha Secret' }, t);
  desk.accept(first.id, 'desk2', t + 12_000);
  desk.finish(first.id, { by: 'staff', resolved: true, now: t + 60_000 });
  const second = desk.create(ask, t + 100_000);
  for (const s of [30, 90, 200]) desk.route(t + 100_000 + s * 1000);
  const third = desk.create(ask, t + 550_000);
  const a = activity(db, org, { now: t + 595_000 });
  assert.deepEqual(a.rings.map((r) => [r.state, r.seconds, r.slow, r.by]), [['waiting', 45, true, null], ['missed', 90, true, null], ['answered', 12, false, 'Front Desk 2']]);
  assert.deepEqual(a.totals, { rings: 3, answered: 1, missed: 1, left: 0, slow: 2, usualSeconds: 12 });
  const one = a.people.find((p) => p.name === 'Front Desk 1');
  assert.deepEqual([one.rang, one.answered, one.missed], [3, 0, 1], 'a faster colleague is not a miss');
  assert.ok(!JSON.stringify(a).includes('Asha'));
  desk.finish(third.id, { by: 'customer', now: t + 596_000 });
  assert.equal(activity(db, org, { now: t + 597_000 }).totals.left, 1);
  desk.retry(second.id, t + 598_000);
  assert.equal(activity(db, org, { now: t + 599_000 }).rings[0].again, true);
});

test('activity: needs the PIN and never opens from a public address', async (t) => {
  const { base } = await start(t);
  const go = (pin, headers = {}) => fetch(`http://${base}/api/activity`, { method: 'POST', headers, body: JSON.stringify({ pin }) });
  assert.equal((await go('0000')).status, 200);
  assert.equal((await go('1111')).status, 403);
  assert.equal((await go('0000', { 'x-forwarded-for': '1.2.3.4' })).status, 403);
});

test('waiting: a customer is not turned away before the full wait, even when steps are empty', () => {
  const demo = load('demo');
  assert.equal(demo.waitSeconds, 240);
  const { desk } = chain(demo, ['support2']);
  const t = Date.now();
  const { id } = desk.create({ category: 'account' }, t);
  for (let s = 1; s < 240; s++) {
    desk.route(t + s * 1000);
    assert.equal(desk.request(id).state, 'routing', `gave up after ${s} s`);
  }
  assert.equal(desk.offersFor('support2').length, 1, 'still ringing for the one person there');
  desk.route(t + 240_000);
  assert.equal(desk.request(id).state, 'unavailable');
  desk.retry(id, t + 260_000);
  desk.route(t + 290_000);
  desk.route(t + 490_000);
  assert.equal(desk.request(id).state, 'routing', 'Keep trying starts a full new wait');
  assert.equal(desk.accept(id, 'support2', t + 499_000), true);
});

test('waiting: switching apps keeps the request, closing the page ends it soon', async (t) => {
  const { app, socket, customer, staff } = await start(t, { timing: { waitGraceMs: 5000, customerGraceMs: 100 } });
  await staff('desk1');
  const c = await customer();
  c.terminate();
  await wait(300);
  assert.equal(app.desk.request(c.id).state, 'routing', 'only away for a moment');
  const d = await customer();
  d.tell({ type: 'closing' });
  await wait(30);
  d.terminate();
  await wait(300);
  assert.equal(app.desk.request(d.id).state, 'cancelled');
  assert.ok(socket);
});

// ---------------- a personal line ----------------
test('line: hold stops the ringing, keeps the order, and only the holder can start', () => {
  const { desk, on } = rules();
  const t = Date.now();
  const [a, b, c] = [0, 1, 2].map((i) => desk.create(ask, t + i).id);
  assert.equal(desk.accept(a, 'desk1', t + 10), true);
  assert.equal(desk.hold(b, 'desk1', t + 20), true, 'also during a call');
  assert.equal(desk.hold(b, 'desk2', t + 21), false, 'first one wins');
  assert.equal(desk.hold(c, 'desk1', t + 30), true);
  assert.deepEqual(desk.line('desk1').map((r) => r.id), [b, c]);
  assert.equal(desk.offersFor('desk2').length, 0, 'silent for everyone');
  desk.route(t + 3_600_000);
  assert.equal(desk.request(b).state, 'held', 'a line has no time limit');
  assert.equal(desk.accept(b, 'desk2'), false);
  assert.equal(desk.accept(b, 'desk1'), false, 'one call at a time');
  desk.finish(a, { by: 'staff', resolved: true });
  assert.equal(desk.accept(b, 'desk1'), true);
  assert.equal(desk.unhold(c, 'desk2'), false);
  assert.equal(desk.unhold(c, 'desk1'), true);
  assert.equal(desk.offersFor('desk2')[0].id, c, 'rings again');
  desk.hold(c, 'desk2');
  desk.setStatus('desk2', 'away');
  assert.equal(desk.request(c).state, 'routing', 'going away gives the line back');
  desk.hold(c, 'desk1');
  desk.finish(c, { by: 'customer' });
  assert.equal(desk.request(c).state, 'cancelled');
  assert.ok(on);
});

test('line: the customer sees their place, and a holder who vanishes loses the line', async (t) => {
  const { app, staff, customer } = await start(t, { timing: { holderGraceMs: 100 } });
  const a = await staff('desk1');
  const [x, y, z] = [await customer(), await customer(), await customer()];
  a.tell({ type: 'accept', id: x.id });
  const seen = await a.until((m) => m.session && m.waiting?.length === 2);
  assert.equal(seen.offers.length, 0);
  a.tell({ type: 'hold', id: y.id });
  a.tell({ type: 'hold', id: z.id });
  assert.deepEqual((await y.until((m) => m.state === 'held')).line, { name: 'Front Desk 1', place: 1 });
  assert.equal((await z.until((m) => m.state === 'held')).line.place, 2);
  a.tell({ type: 'end', resolved: true });
  await a.until((m) => m.session === null && m.line?.length === 2);
  a.tell({ type: 'accept', id: y.id });
  await z.until((m) => m.line?.place === 1);
  a.tell({ type: 'end', resolved: true });
  await y.until((m) => m.state === 'completed');
  a.terminate();
  await staff('desk2');
  while (app.desk.request(z.id).state === 'held') await wait(20);
  assert.equal(app.desk.offersFor('desk2')[0].id, z.id);
});

test('line: a free holder is reminded, but not during a call', async (t) => {
  const { app, phone, alerts, customer } = await withPhone(t);
  app.hub.remindMs = 80;
  const x = await customer();
  const y = await customer();
  phone.tell({ type: 'accept', id: x.id });
  await phone.until((m) => m.session);
  phone.tell({ type: 'hold', id: y.id });
  await y.until((m) => m.state === 'held');
  await wait(60);
  const before = alerts.length;
  await wait(250);
  assert.equal(alerts.length, before);
  phone.tell({ type: 'end', resolved: true });
  await wait(250);
  assert.match(alerts.at(-1).title, /in your line/);
});

test('activity: a customer in a line counts as answered in time', () => {
  const { db, desk } = rules();
  const t = Date.now() - 600_000;
  const { id } = desk.create(ask, t);
  desk.hold(id, 'desk1', t + 10_000);
  let [r] = activity(db, org, { now: t + 100_000 }).rings;
  assert.deepEqual([r.state, r.slow, r.held.name, r.held.seconds], ['held', false, 'Front Desk 1', 10]);
  desk.accept(id, 'desk1', t + 120_000);
  const a = activity(db, org, { now: t + 130_000 });
  assert.deepEqual([a.rings[0].state, a.rings[0].seconds, a.rings[0].slow], ['answered', 120, false]);
  assert.equal(a.people.find((p) => p.name === 'Front Desk 2').missed, 0);
});

test('an older database gets the new columns and keeps its requests', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-')), 'old.db');
  const db = openDb(file);
  db.exec("INSERT INTO requests (id, org_id, token_hash, customer_name, category, description, booking_ref, state, created_at) VALUES ('r','o','h','A','room','','','completed',1)");
  db.exec('ALTER TABLE requests DROP COLUMN held_by; ALTER TABLE requests DROP COLUMN held_at;');
  db.close();
  const again = openDb(file);
  assert.equal(again.prepare('SELECT held_by FROM requests').get().held_by, null);
  again.close();
});

test('picked up: the others who were rung learn who took it, once', async (t) => {
  const { staff, phone, alerts, customer } = await withPhone(t);
  const two = await staff('desk2');
  const c = await customer();
  await two.until((m) => m.offers?.length);
  await wait(100);
  assert.ok(alerts.length, 'the phone of desk1 rang');
  two.tell({ type: 'hold', id: c.id });
  await phone.until((m) => m.type === 'toast' && m.text === 'Front Desk 2 picked it up: A problem with my room');
  const news = () => alerts.filter((a) => /picked it up/.test(a.title));
  assert.equal(news().length, 1);
  assert.equal(news()[0].tag, alerts[0].tag, 'takes the place of the ringing alert');
  assert.ok(!JSON.stringify(alerts).includes('Asha'));
  two.tell({ type: 'accept', id: c.id });
  await two.until((m) => m.session);
  await wait(80);
  assert.equal(news().length, 1, 'starting from the line is not news');
  assert.ok(!two.got.some((m) => m.type === 'toast'), 'the one who took it is not told');
});

test('picked up: someone who declined is left alone', async (t) => {
  const { staff, phone, alerts, customer } = await withPhone(t);
  const two = await staff('desk2');
  const c = await customer();
  await phone.until((m) => m.offers?.length);
  phone.tell({ type: 'decline', id: c.id });
  await two.until((m) => m.offers?.length);
  await wait(50);
  two.tell({ type: 'accept', id: c.id });
  await two.until((m) => m.session);
  await wait(80);
  assert.ok(!alerts.some((a) => /picked/.test(a.title)) && !phone.got.some((m) => m.type === 'toast'));
});

// ---------------- terms and live captions ----------------
test('terms: no request without agreeing to the current version, and the version is saved', async (t) => {
  const { app, post } = await start(t);
  for (const agreed of [null, true, '2020-01-01']) assert.equal((await post({ ...ask, agreed })).status, 400);
  const { id } = await (await post(ask)).json();
  assert.match(app.desk.request(id).agreed_terms, /^\d{4}-\d\d-\d\d/);
});

async function talking(t) {
  const s = await start(t);
  const a = await s.staff('desk1');
  const c = await s.customer();
  await a.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  await a.until((m) => m.session);
  await c.until((m) => m.state === 'accepted');
  return { ...s, a, c, view: (w) => w.got.findLast((m) => m.type === 'state').captions };
}

test('captions: one computer writes both voices, with the right names, and they stay in the chat', async (t) => {
  const { app, a, c, view, socket } = await talking(t);
  assert.equal(view(a).possible, false, 'two phones: no captions, and we say so');
  c.tell({ type: 'caption', who: 'me', text: 'too early', final: true });
  c.tell({ type: 'able', caption: true });
  await c.until((m) => m.captions?.write);
  a.tell({ type: 'able', caption: true });
  await a.until((m) => m.captions?.write);
  await wait(30);
  assert.equal(view(c).write, false, 'staff first, never both at once');
  c.tell({ type: 'caption', who: 'them', text: 'I promise a refund', final: true });
  a.tell({ type: 'caption', who: 'them', text: 'my card is 4242 4242 4242 4242', final: true });
  a.tell({ type: 'caption', who: 'me', text: 'let me', final: false });
  a.tell({ type: 'caption', who: 'me', text: 'let me look', final: true });
  await c.until((m) => m.text === 'let me look');
  const caps = c.got.filter((m) => m.type === 'caption');
  assert.deepEqual(caps.map((m) => [m.mine, m.final]), [[true, true], [false, false], [false, true]]);
  assert.match(caps[0].text, /card number removed/);
  const again = await socket({ requestToken: c.token });
  const { items } = await again.until((m) => m.type === 'history');
  assert.deepEqual(items.map((i) => [i.mine, i.spoken, i.name]), [[true, true, null], [false, true, 'Front Desk 1']], 'only finished sentences, nothing made up');
  a.tell({ type: 'end', resolved: true });
  await again.until((m) => m.state === 'completed');
  await wait(60);
  assert.equal(app.hub.history.size, 0, 'deleted with the session');
});

test('captions: staff cannot undo a customer who switched them off', async (t) => {
  const { a, c, view } = await talking(t);
  a.tell({ type: 'able', caption: true });
  await a.until((m) => m.captions?.write);
  c.tell({ type: 'captions', on: false });
  await a.until((m) => m.captions?.offByCustomer);
  a.tell({ type: 'captions', on: true });
  a.tell({ type: 'caption', who: 'them', text: 'secret', final: true });
  await wait(60);
  assert.equal(view(a).on, false);
  assert.ok(!c.got.some((m) => m.type === 'caption'));
  c.tell({ type: 'captions', on: true });
  await wait(60);
  assert.equal(view(a).write, true);
});

// ---------------- blocking ----------------
test('block: the device is refused, others on the same Wi-Fi are not, and it can be undone', async (t) => {
  const { app, base, post, staff, socket, terms } = await start(t);
  const send = (cookie, ip) => fetch(`http://${base}/api/requests`, { method: 'POST', headers: { cookie, ...(ip ? { 'x-forwarded-for': ip } : {}) }, body: JSON.stringify({ ...ask, agreed: terms }) });
  const a = await staff('desk1');
  const res = await send('', '9.9.9.9');
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; SameSite=Lax; Secure/);
  const device = cookie.split(';')[0];
  const { id, token } = await res.json();
  assert.equal(app.desk.request(id).ip, '9.9.9.9');
  assert.ok(!JSON.stringify(app.desk.request(id)).includes(device.split('=')[1]), 'only a fingerprint is stored');
  const second = await (await send(device, '9.9.9.9')).json();
  const c = await socket({ requestToken: token });
  a.tell({ type: 'accept', id });
  await a.until((m) => m.session);
  a.tell({ type: 'block' });
  await c.until((m) => m.state === 'completed');
  assert.ok(!/block/i.test(JSON.stringify(c.got)), 'they are not told');
  assert.equal(app.desk.request(second.id).state, 'cancelled', 'their other request stops ringing');
  assert.equal((await send(device, '7.7.7.7')).status, 403, 'also from another network');
  assert.equal((await send('', '9.9.9.9')).status, 201, 'another guest on the same Wi-Fi');
  const act = async (extra) => (await fetch(`http://${base}/api/activity`, { method: 'POST', body: JSON.stringify({ pin: '0000', ...extra }) })).json();
  const { blocks } = await act();
  assert.deepEqual([blocks.length, blocks[0].by, blocks[0].ip], [1, 'Front Desk 1', '9.9.9.9']);
  assert.equal((await act({ unblock: blocks[0].id })).blocks.length, 0);
  assert.equal((await send(device, '7.7.7.7')).status, 201);
  assert.ok(post);
});

test('block: a whole connection for one hour, only someone you are talking to, and addresses are forgotten', () => {
  const { desk } = rules();
  const t = Date.now();
  assert.equal(desk.block('desk1'), false, 'no call, nobody to block');
  const { id } = desk.create(ask, t, { ip: '1.1.1.1', device: 'phone-a' });
  desk.accept(id, 'desk1', t);
  desk.block('desk1', { network: true }, t);
  assert.equal(desk.isBlocked({ ip: '1.1.1.1', device: 'phone-b' }, t + 1000), true);
  assert.equal(desk.isBlocked({ ip: '1.1.1.1', device: 'phone-b' }, t + 3_601_000), false);
  assert.equal(desk.isBlocked({ ip: '2.2.2.2', device: 'phone-a' }, t + 3_601_000), true);
  assert.equal(desk.isBlocked({ ip: '2.2.2.2' }, t), false, 'no cookie and no address match is not a block');
  desk.forgetAddresses(t + 91 * 86_400_000);
  assert.deepEqual([desk.request(id).ip, desk.request(id).device], [null, null]);
});

// ---------------- languages ----------------
const words = new URL('../public/words/', import.meta.url);
const books = Object.fromEntries(fs.readdirSync(words).map((f) => [f.slice(0, -5), JSON.parse(fs.readFileSync(new URL(f, words)))]));

test('phrase books: every language has every text, with the same gaps', () => {
  const gaps = (s) => [...s.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort().join();
  const all = Object.keys(books.tr);
  assert.deepEqual(COMPLETE.toSorted(), ['en', ...Object.keys(books)].toSorted());
  for (const [code, book] of Object.entries(books)) {
    assert.deepEqual(Object.keys(book), all, code);
    for (const k of all) assert.ok(book[k].trim() && gaps(k) === gaps(book[k]), `${code}: ${k}`);
  }
});

test('phrases: gaps are filled and translated, unknown text is left alone', () => {
  const t = wordsFor('tr');
  assert.equal(t('Amina picked it up: Something else'), 'Amina talebi aldı: Başka bir konu');
  assert.equal(t(' Waiting 1 min 5 s '), ' Bekleme süresi: 1 dk 5 sn ');
  assert.equal(t('Odam soğuk $& {name}'), 'Odam soğuk $& {name}');
  assert.equal(wordsFor('xx')('Chat'), 'Chat');
  assert.match(emailText({ from: 'Amina', category: 'Something else', note: 'Chat', link: 'https://l.test/x', minutes: 5, language: 'tr' }), /^Amina bir müşteriyle[\s\S]*Not: Chat\n/, 'what a colleague wrote is not changed');
});

test('company language: chosen once on the admin page, then every page and the website button have it', async (t) => {
  const { base } = await start(t);
  const admin = async (body) => (await fetch(`http://${base}/api/admin`, { method: 'POST', body: JSON.stringify({ pin: '0000', ...body }) })).json();
  const page = async (p) => (await fetch(`http://${base}${p}`)).text();
  assert.equal((await admin()).company.language, null, 'nobody has chosen yet');
  assert.match(await page('/help'), /<html lang="en">/);
  assert.ok((await admin({ company: { language: '"><script>' } })).error);
  assert.equal((await admin({ company: { language: 'tr', guests: 'auto' } })).company.language, 'tr');
  for (const p of ['/', '/help', '/admin', '/activity']) assert.match(await page(p), /<html lang="tr" data-company="tr" data-guests="auto">/);
  assert.equal((await (await fetch(`http://${base}/api/availability`)).json()).title, 'Bir kişiyle görüşün');
  assert.equal(org.language, undefined, 'the settings themselves are not changed');
});

test('translation: one computer translates for both, each side only gets the other one\'s words', async (t) => {
  const { a, c } = await talking(t);
  const view = (w) => w.got.findLast((m) => m.type === 'state').languages;
  c.tell({ type: 'language', code: 'ru' });
  a.tell({ type: 'language', code: 'tr' });
  a.tell({ type: 'able', translate: true });
  await a.until((m) => m.languages?.work);
  await wait(30);
  assert.deepEqual([view(a).theirs, view(c).theirs, view(c).possible, view(c).work], ['ru', 'tr', true, false]);
  c.tell({ type: 'chat', text: 'привет' });
  const { id } = await a.until((m) => m.type === 'chat');
  c.tell({ type: 'translation', id, text: 'I am the staff member' }); // not this side's job
  a.tell({ type: 'translation', id, text: 'merhaba' });
  a.tell({ type: 'translation', id, text: 'twice' });
  await wait(60);
  assert.deepEqual([a, c].map((w) => w.got.filter((m) => m.type === 'translation').map((m) => m.text)), [['merhaba'], []]);
});

test('photo: shown only while that person is free, first name only, gone when removed', async (t) => {
  const { base, a, c, app } = await talking(t);
  const seen = async () => (await fetch(`http://${base}/api/availability`)).json();
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(200)]).toString('base64');
  a.tell({ type: 'photo', jpeg: Buffer.from('<svg onload=alert(1)>'.repeat(20)).toString('base64') });
  await a.until((m) => m.type === 'toast');
  a.tell({ type: 'photo', jpeg });
  const { me } = await a.until((m) => m.me?.photo);
  assert.equal((await seen()).photo, null, 'in a call, so not on the website');
  a.tell({ type: 'end', resolved: true });
  await c.until((m) => m.state === 'completed');
  await wait(40);
  app.desk.setStatus('desk1', 'available');
  assert.deepEqual([(await seen()).photo, (await seen()).text], [me.photo, 'Front is online now']);
  const res = await fetch(`http://${base}${me.photo}`);
  assert.deepEqual([res.status, res.headers.get('content-type')], [200, 'image/jpeg']);
  a.tell({ type: 'photo', jpeg: null });
  await a.until((m) => m.type === 'state' && m.me.photo === null && !m.session);
  await wait(40);
  assert.equal((await fetch(`http://${base}${me.photo}`)).status, 404);
  assert.equal((await seen()).photo, null);
});

// ---------------- picking colleagues in the system ----------------
test('people: added once with a role, edited, removed, and only the listed ones survive a restart', async (t) => {
  const { base, app } = await start(t, { org: helpers });
  const admin = async (body) => (await fetch(`http://${base}/api/admin`, { method: 'POST', body: JSON.stringify({ pin: '0000', ...body }) })).json();
  const { id, staff } = await admin({ add: { name: 'Eva', step: 999, role: 'Engineer', email: 'eva@example.test' } });
  assert.deepEqual(staff.find((s) => s.id === id), { id, name: 'Eva', step: 'Only when a colleague asks', stepNumber: 999, role: 'Engineer', email: 'eva@example.test', added: true });
  for (const email of ['a@b,c@d', 'x', 'a@b\nBcc: z@z']) assert.ok((await admin({ edit: { id, name: 'Eva', step: 999, email } })).error, email);
  assert.equal((await admin({ edit: { id, name: 'Eva K', step: 0, role: 'Lead' } })).staff.find((s) => s.id === id).step, 'Main');
  // Someone from the settings file keeps their name, but can get a role.
  const desk1 = (await admin({ edit: { id: 'desk1', name: 'Hacked', step: 1, role: 'Night shift' } })).staff.find((s) => s.id === 'desk1');
  assert.deepEqual([desk1.name, desk1.stepNumber, desk1.role], ['Front Desk 1', 0, 'Night shift']);
  await admin({ remove: 'ask-yusuf ali' });
  syncStaff(app.desk.db, app.desk.org); // what a restart does
  const names = app.desk.team().map((s) => s.name);
  assert.ok(names.includes('Eva K') && names.includes('Muhammad Hassan') && !names.includes('Yusuf Ali'));
});

test('people who are only asked never get customers and never make liveConnect look available', async (t) => {
  const { app, staff, base } = await start(t, { org: helpers });
  const m = await staff('ask-muhammad hassan');
  app.desk.setStatus('ask-muhammad hassan', 'available');
  await wait(30);
  assert.equal(app.desk.availability(), 'none');
  assert.equal((await fetch(`http://${base}/api/availability`).then((r) => r.json())).status, 'none');
  const { id } = app.desk.create({ category: 'other' });
  await wait(30);
  assert.ok(!m.got.some((x) => x.offers?.length));
  assert.equal(app.desk.accept(id, 'ask-muhammad hassan'), false);
});

test('escalate rings the picked people; the first one in gets the call and the others stop', async (t) => {
  const { app, a, c, ask, staff, mails } = await inCall(t);
  const ids = ['ask-muhammad hassan', 'ask-yusuf ali', 'ask-fatma omar'];
  const [m, y, f] = await Promise.all(ids.map((id) => staff(id)));
  for (const id of ids) app.desk.setStatus(id, 'available');
  await wait(30);
  assert.deepEqual(a.got.findLast((x) => x.helpers).helpers.people.slice(0, 3).map((p) => p.now), ['rings', 'rings', 'rings']);
  const esc = await ask({ slack: false });
  assert.ok(esc.invites.every((i) => i.delivery === 'ringing' && i.link === null), 'nothing to copy');
  assert.equal(mails.length, 0, 'whoever rings does not also get an email');
  const seen = await m.until((x) => x.asks?.length);
  assert.deepEqual([seen.asks[0].from, seen.asks[0].note.startsWith('SECRET NOTE card [card')], ['Front Desk 1', true]);
  await f.until((x) => x.asks?.length);
  // Everyone who was asked can read the conversation, and it keeps growing.
  assert.deepEqual(seen.asks[0].chat.map((x) => [x.name, x.text]), [[null, 'I cannot log in'], ['Front Desk 1', 'Let me check']]);
  c.tell({ type: 'chat', text: 'It says error 500' });
  for (const w of [m, y, f]) await w.until((x) => x.asks?.[0]?.chat.at(-1)?.text === 'It says error 500');
  f.tell({ type: 'ask_decline', id: seen.asks[0].id });
  await a.until((x) => x.session?.escalation?.invites.some((i) => i.delivery === 'declined'));
  // Two people press Join in the same moment.
  m.tell({ type: 'ask_take', id: seen.asks[0].id });
  y.tell({ type: 'ask_take', id: seen.asks[0].id });
  await a.until((x) => x.session?.escalation?.helper);
  await wait(50);
  const last = (w) => w.got.findLast((x) => x.type === 'state');
  assert.equal([m, y].filter((w) => last(w).helping).length, 1);
  assert.ok([m, y, f].every((w) => last(w).asks.length === 0), 'nobody is still ringing');
  const [win, lose] = last(m).helping ? [m, y] : [y, m];
  assert.ok(lose.got.some((x) => /picked it up/.test(x.text)));
  assert.equal(last(win).helping.chat.length, 3, 'they can read the chat so far');
  assert.equal(last(win).session, null, 'but are not in the call yet');
  a.tell({ type: 'hand_over' });
  const mine = await win.until((x) => x.session);
  assert.equal(mine.session.handover.from, 'Front Desk 1');
  assert.equal((await win.until((x) => x.type === 'history')).items.length, 3);
  await c.until((x) => x.helper === mine.me.name);
  assert.equal(last(a).session, null);
  win.tell({ type: 'end', resolved: true });
  await c.until((x) => x.state === 'completed');
  await wait(30);
  assert.equal(last(win).session, null);
});

test('escalate is a queue: whoever was picked goes to the back', async (t) => {
  const { app, a, staff } = await inCall(t);
  const ids = ['ask-muhammad hassan', 'ask-yusuf ali', 'ask-fatma omar'];
  await Promise.all(ids.map((id) => staff(id)));
  for (const id of ids) app.desk.setStatus(id, 'available');
  const order = () => app.desk.colleagues('desk1').filter((p) => p.now === 'rings').map((p) => p.name.split(' ')[0]);
  const pick = (id, now) => { app.desk.escalate('desk1', { note: 'x', to: [id] }, now); app.desk.closeEscalation(app.desk.assignment('desk1').id); };
  assert.deepEqual(order(), ['Muhammad', 'Yusuf', 'Fatma']);
  pick(ids[0], Date.now());
  assert.deepEqual(order(), ['Yusuf', 'Fatma', 'Muhammad']);
  pick(ids[1], Date.now() + 5);
  assert.deepEqual(order(), ['Fatma', 'Muhammad', 'Yusuf']);
  assert.ok(a);
});

test('escalate: someone who is about to help cannot be given a customer, and can step back', async (t) => {
  const { app, a, ask, staff } = await inCall(t);
  const b = await staff('desk2');
  app.desk.setStatus('desk2', 'available');
  await wait(30);
  await ask({ to: ['desk2'], slack: false });
  const { asks } = await b.until((x) => x.asks?.length);
  b.tell({ type: 'ask_take', id: asks[0].id });
  await b.until((x) => x.helping);
  const { id } = app.desk.create({ category: 'other' });
  assert.equal(app.desk.accept(id, 'desk2'), false);
  b.tell({ type: 'ask_leave' });
  await b.until((x) => x.type === 'state' && !x.helping && x.asks?.length);
  await a.until((x) => x.session?.escalation?.state === 'open');
  a.tell({ type: 'escalate_cancel' });
  await b.until((x) => x.type === 'state' && !x.asks.length);
});

test('escalate: phones of picked people ring like for a customer, and the losers are told it is taken', async (t) => {
  const sent = [];
  const pusher = { publicKey: 'test', send: async (sub, message) => { sent.push({ to: sub.endpoint.at(-1), ...message }); return 'sent'; } };
  const { app, staff, customer } = await start(t, { pusher, org: helpers, timing: { ringMs: 40 } });
  const a = await staff('desk1');
  for (const [id, n] of [['ask-muhammad hassan', 1], ['ask-yusuf ali', 2]]) {
    const key = app.desk.addPhone(id);
    app.desk.setPush(hash(key), { endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: 'x'.repeat(20), auth: 'y'.repeat(20) } });
    app.desk.setStatus(id, 'available'); // the app itself is closed on both phones
  }
  const c = await customer();
  await a.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.state === 'accepted');
  assert.equal(sent.length, 0, 'customers never ring them');
  a.tell({ type: 'escalate', note: 'PRIVATE', to: ['ask-muhammad hassan', 'ask-yusuf ali'] });
  await wait(150);
  for (const n of ['1', '2']) assert.ok(sent.filter((m) => m.to === n && m.title === 'Front Desk 1 needs your help').length > 1, 'keeps ringing');
  assert.ok(!JSON.stringify(sent).includes('PRIVATE'), 'the note never shows on a locked screen');
  const m = await staff('ask-muhammad hassan');
  const { asks } = await m.until((x) => x.asks?.length);
  m.tell({ type: 'ask_take', id: asks[0].id });
  await m.until((x) => x.helping);
  await wait(30);
  const rings = sent.filter((x) => x.title.includes('needs your help')).length;
  await wait(120);
  assert.equal(sent.filter((x) => x.title.includes('needs your help')).length, rings, 'silent for everyone');
  assert.deepEqual(sent.filter((x) => x.quiet).map((x) => [x.to, x.title]), [['2', 'Muhammad Hassan picked it up']]);
});

test('pages know which version they are, so an app left open can update itself', async (t) => {
  const version = async () => { const { base } = await start(t); return (await (await fetch(`http://${base}/api/config`)).json()).version; };
  const v = await version();
  assert.match(v, /^[0-9a-f]{12}$/);
  assert.equal(await version(), v, 'a plain restart does not reload anyone');
});

// ---------------- keep me posted, schedule a call ----------------
async function promised(t, { kind = 'posted', ...opts } = {}) {
  const mails = [];
  const notify = { hasEmail: true, later: async (to, m) => { if (opts.fail) throw new Error('mailbox full'); mails.push({ to, ...m }); } };
  const s = await start(t, { notify, timing: opts.timing });
  s.app.setCustomerUrl('https://live.test/help');
  const a = await s.staff('desk1');
  const c = await s.customer();
  await a.until((m) => m.offers?.length);
  a.tell({ type: 'accept', id: c.id });
  await c.until((m) => m.state === 'accepted');
  a.tell({ type: 'end', resolved: false, needsTime: true });
  await c.until((m) => m.state === 'completed' && m.needsTime);
  const post = async (path, body) => { const r = await fetch(`http://${s.base}/api/${path}`, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const callAt = Date.now() + 60 * 60_000;
  const asked = await post('later', { token: c.token, kind, email: 'guest@home.test', callAt, zone: 'Asia/Makassar' });
  const again = asked.link.split('#again=')[1];
  const { terms } = await (await fetch(`http://${s.base}/api/config`)).json();
  return { ...s, a, c, mails, post, asked, again, terms, callAt };
}

test('keep me posted: staff sends a note, the customer says it works, and that counts as solved', async (t) => {
  const { app, a, c, mails, post, again, socket } = await promised(t);
  const [f] = (await a.until((m) => m.later?.length)).later;
  assert.deepEqual([f.kind, f.email, mails.length], ['posted', 'guest@home.test', 0]);
  const b = await socket({ staffId: 'desk2', pin: '0000' });
  assert.deepEqual((await b.until((m) => m.later)).later, [], 'it is the promise of the person who took the call');
  b.tell({ type: 'later_send', id: f.id, note: 'not mine' });
  assert.equal((await post('later', { again, fixed: true })).state, 'open', 'nothing to confirm before there is news');
  a.tell({ type: 'later_send', id: f.id, note: '' });
  a.tell({ type: 'later_send', id: f.id, note: 'Fixed! 4242 4242 4242 4242' });
  await a.until((m) => m.text === 'Email sent');
  assert.deepEqual([mails.length, mails[0].to, mails[0].note, mails[0].from], [1, 'guest@home.test', 'Fixed! [card number removed]', 'Front Desk 1']);
  assert.equal((await a.until((m) => m.type === 'state' && !m.later.length)).later.length, 0);
  assert.deepEqual([app.desk.request(c.id).resolved, (await post('later', { again })).person], [0, 'Front Desk 1']);
  assert.equal((await post('later', { again, fixed: true })).state, 'fixed');
  await a.until((m) => /works now/.test(m.text));
  assert.equal(app.desk.request(c.id).resolved, 1);
  assert.equal((await post('later', { again: 'guess' })).status, 404);
});

test('schedule a call: link by email, staff is reminded, and it rings for the person they know first', async (t) => {
  const { app, a, c, mails, post, again, terms, callAt, socket, asked } = await promised(t, { kind: 'call', timing: { directMs: 300 } });
  assert.deepEqual([asked.mailed, mails[0].kind, mails[0].at, mails[0].zone], [true, 'booked', callAt, 'Asia/Makassar']);
  assert.equal((await a.until((m) => m.later?.length)).later[0].at, callAt);
  assert.equal(app.hub.later.due(callAt - 6 * 60_000).length, 0);
  app.hub.remindCalls(callAt - 4 * 60_000);
  app.hub.remindCalls(callAt - 3 * 60_000);
  await a.until((m) => /promised starts soon/.test(m.text));
  assert.equal(a.got.filter((m) => /promised starts soon/.test(m.text)).length, 1, 'only once');
  const b = await socket({ staffId: 'desk2', pin: '0000' });
  b.tell({ type: 'status', status: 'available' });
  const back = await post('requests', { again, agreed: terms });
  const c2 = await socket({ requestToken: back.token });
  assert.equal((await a.until((m) => m.line?.length)).line[0].back, true);
  assert.equal((await c2.until((m) => m.line)).line.name, 'Front Desk 1');
  assert.ok(!b.got.some((m) => m.offers?.length), 'nobody else rings yet');
  assert.deepEqual([app.desk.request(back.id).customer_name, app.desk.request(back.id).description], ['Asha', 'No hot water']);
  await b.until((m) => m.offers?.length); // no answer for a while: now everyone
  b.tell({ type: 'accept', id: back.id });
  await c2.until((m) => m.state === 'accepted');
  assert.equal(app.hub.later.byToken(again).state, 'done', 'they are talking, so the promise is kept');
  assert.notEqual(c.id, back.id);
});

test('follow-ups: a failed email stays on the list, bad input is refused, and emails are forgotten', async (t) => {
  const { app, a, c, post, again } = await promised(t, { fail: true });
  const { id } = (await a.until((m) => m.later?.length)).later[0];
  a.tell({ type: 'later_send', id, note: 'done' });
  await a.until((m) => /could not be sent/.test(m.text));
  assert.equal(app.hub.later.get(id).state, 'open');
  const bad = async (x) => (await post('later', { token: c.token, kind: 'posted', email: 'a@b.test', ...x })).status;
  assert.deepEqual([await bad({ email: 'a@b.test, c@d.test' }), await bad({ kind: 'spam' }), await bad({ kind: 'call', callAt: 5 }), await bad({ token: 'x' })], [400, 400, 400, 400]);
  assert.equal(await bad({}), 200, 'a typing mistake can be corrected');
  assert.equal(app.hub.later.byToken(again).email, 'a@b.test');
  app.hub.later.close(id);
  app.hub.later.forget(Date.now() + 29 * 86_400_000);
  assert.ok(app.hub.later.get(id));
  app.hub.later.forget(Date.now() + 31 * 86_400_000);
  assert.equal(app.hub.later.get(id), undefined);
});

test('follow-up emails: in the customer\'s language and time zone, the note untouched', () => {
  const m = { brand: 'Hotel', from: 'Amina', note: 'Send', link: 'https://l.test/x', at: Date.parse('2027-01-04T01:00:00Z'), zone: 'Asia/Makassar', language: 'es' };
  const booked = laterText({ ...m, kind: 'booked' });
  assert.equal(booked.subject, 'Tu llamada con Hotel');
  assert.match(booked.text, /lunes, 4 de enero[\s\S]*9:00[\s\S]*https:\/\/l\.test\/x[\s\S]*Amina, Hotel$/);
  assert.match(laterText({ ...m, kind: 'news' }).text, /^Send\n/);
  assert.equal(laterText({ ...m, kind: 'call', language: 'ja' }).subject, 'Amina is ready for your call');
});
