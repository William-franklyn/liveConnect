import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../server/app.js';
import { openDb, syncStaff, checkOrg, everyone, hash } from '../server/db.js';
import { Desk } from '../server/desk.js';
import { maskCards, clientIp } from '../server/safety.js';
import { summarize } from '../server/report.js';

const load = (name) => JSON.parse(fs.readFileSync(new URL(`../config/${name}.json`, import.meta.url)));
const hotel = load('hotel');
// A small two-step chain keeps most tests short.
const org = { ...hotel, steps: [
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

test('software company: a different chain works with no code change', () => {
  const tech = load('software-support');
  const { desk, asked } = chain(tech);
  const t = Date.now();
  desk.create({ category: 'integration' }, t);
  desk.route(t + 30_000);
  assert.deepEqual([...asked()].sort(), ['integrations1', 'support1', 'support2'], 'only the engineer who covers integrations');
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
  const app = createApp({ org: { ...org, ...opts.org }, dbFile: ':memory:', timing: { tickMs: 20, customerGraceMs: 150, staffGraceMs: 150, returnMs: 0, ...opts.timing } });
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
  const post = (body) => fetch(`http://${base}/api/requests`, { method: 'POST', body: JSON.stringify(body) });
  const staff = async (id) => {
    const ws = await socket({ staffKey: app.issuedKeys.find((k) => k.id === id).key });
    ws.tell({ type: 'status', status: 'available' });
    await ws.until((m) => m.me?.status === 'available');
    return ws;
  };
  const customer = async () => {
    const { id, token } = await (await post(ask)).json();
    return Object.assign(await socket({ requestToken: token }), { id, token });
  };
  return { app, base, socket, post, staff, customer };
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
  const list = fs.readFileSync(new URL('../public/backdrop.js', import.meta.url), 'utf8').match(/CITIES = \[(.*?)\]/)[1].match(/[a-z-]+/g);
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
