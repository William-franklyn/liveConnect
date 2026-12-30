// hub.js
// Live connections. Each customer and each staff member has one WebSocket.
// The hub sends everyone their current state and passes chat and WebRTC setup
// messages between the two people in a session, and only those two.

import { WebSocketServer, WebSocket } from 'ws';
import { RateLimit, maskCards, pinOk } from './safety.js';

const REPLACED = 4001; // opened somewhere else
const DENIED = 4003; // bad key or token

export class Hub {
  constructor(desk, { iceServers = [], tickMs = 1000, customerGraceMs = 45000, staffGraceMs = 30000, returnMs = 8000 } = {}) {
    this.desk = desk;
    this.iceServers = iceServers;
    this.customerGraceMs = customerGraceMs;
    this.staffGraceMs = staffGraceMs;
    this.customers = new Map(); // request id -> socket
    this.staff = new Map(); // staff id -> socket
    this.missing = new Map(); // "c:id" or "s:id" -> when we first noticed they were gone
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    desk.isOnline = (id) => this.staff.has(id);
    // Wi-Fi blinks, and after a server restart everybody needs a moment to
    // reconnect. Without this, a waiting customer would be told "nobody is here".
    this.lastDrop = Date.now();
    desk.mayReturn = (now) => now - this.lastDrop < returnMs;
    desk.onChange = () => this.push();
    this.ticker = setInterval(() => this.tick(), tickMs);
    this.pinger = setInterval(() => this.ping(), 10_000);
  }

  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/ws') return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.greet(ws, req));
    });
  }

  // The first message must say who you are. We don't put the key in the URL,
  // because URLs end up in logs and browser history.
  greet(ws, http) {
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    ws.on('error', () => {});
    const timer = setTimeout(() => ws.close(DENIED, 'Sign in first'), 8000);
    ws.on('close', () => clearTimeout(timer));
    ws.once('message', (raw) => {
      clearTimeout(timer);
      const msg = parse(raw);
      const person = msg?.staffKey ? this.desk.staffByKey(msg.staffKey)
        : msg?.staffId && pinOk(http, msg.pin) ? this.desk.staff(String(msg.staffId)) : null;
      const req = msg?.requestToken ? this.desk.requestByToken(msg.requestToken) : null;
      // Keys and tokens are 24 random bytes, so guessing one is not realistic.
      if (!person && !req) return ws.close(DENIED, 'Not recognised');
      if (person) this.join(ws, this.staff, person.id, (m) => this.fromStaff(person.id, m));
      else this.join(ws, this.customers, req.id, (m) => this.fromCustomer(req.id, m));
    });
  }

  join(ws, map, id, handle) {
    map.get(id)?.close(REPLACED, 'Opened somewhere else');
    map.set(id, ws);
    const chatLimit = new RateLimit(10, 5000);
    ws.on('message', (raw) => {
      const msg = parse(raw);
      if (!msg || map.get(id) !== ws) return;
      if (msg.type === 'chat' && !chatLimit.allow('x')) return send(ws, { type: 'notice', text: 'Too many messages. Wait a few seconds.' });
      handle(msg);
    });
    ws.on('close', () => {
      if (map.get(id) !== ws) return; // an old socket that was replaced
      map.delete(id);
      if (map === this.staff) this.lastDrop = Date.now();
      this.desk.route();
    });
    this.desk.route(); // someone new may change who is reachable; also pushes state
  }

  // ---------------- messages ----------------
  fromCustomer(id, msg) {
    const req = this.desk.request(id);
    if (msg.type === 'leave') this.desk.finish(id, { by: 'customer' });
    else if (msg.type === 'retry') this.desk.retry(id);
    else if (inSession(req)) {
      if (msg.type === 'ready') this.desk.activate(id);
      this.pass(msg, this.customers.get(id), this.staff.get(req.assigned_to));
    }
  }

  fromStaff(id, msg) {
    if (msg.type === 'status') return this.desk.setStatus(id, msg.status);
    if (msg.type === 'opt_in') return this.desk.setOptIn(id, msg.yes === true);
    if (msg.type === 'decline') return this.desk.decline(String(msg.id), id);
    if (msg.type === 'accept') {
      if (!this.desk.accept(String(msg.id), id)) send(this.staff.get(id), { type: 'notice', text: 'That request was already taken or closed.' });
      return;
    }
    // Everything below only works on the request the DATABASE says is theirs.
    // The browser never gets to name which session it is talking to.
    const req = this.desk.assignment(id);
    if (!req) return;
    if (msg.type === 'end') this.desk.finish(req.id, { by: 'staff', resolved: msg.resolved === true });
    else this.pass(msg, this.staff.get(id), this.customers.get(req.id));
  }

  pass(msg, from, to) {
    if (msg.type === 'chat') {
      const text = maskCards(String(msg.text || '').trim()).slice(0, 1000);
      if (!text) return;
      if (to?.readyState !== WebSocket.OPEN) return send(from, { type: 'notice', text: 'Not sent: the other person is reconnecting.' });
      send(to, { type: 'chat', text });
      send(from, { type: 'chat', text, mine: true }); // echo = it really was sent
    } else if (msg.type === 'ready') send(to, { type: 'peer_ready' });
    else if (msg.type === 'signal') send(to, { type: 'signal', data: msg.data });
    else if (msg.type === 'media') send(to, { type: 'media', mic: !!msg.mic, cam: !!msg.cam, screen: !!msg.screen });
  }

  // ---------------- state sent to browsers ----------------
  // We always send the full current state, never "add this" or "remove that".
  // A browser that missed a message is correct again after the next one.
  push() {
    for (const [id, ws] of this.customers) {
      const r = this.desk.request(id);
      const helper = r.assigned_to ? this.desk.staff(r.assigned_to) : null;
      send(ws, {
        type: 'state', state: r.state, id: r.id,
        // The customer learns which team is being asked, not why one was missed.
        steps: this.desk.trail(r).map((t) => ({ name: t.name, mode: t.now ? 'now' : t.missed ? 'missed' : 'next' })),
        helper: inSession(r) ? helper?.name : null,
        helperOnline: inSession(r) && this.staff.has(r.assigned_to),
        iceServers: inSession(r) ? this.iceServers : [],
      });
    }
    for (const [id, ws] of this.staff) {
      const me = this.desk.staff(id);
      if (!me) { ws.close(DENIED, 'Access removed'); continue; }
      const mine = this.desk.assignment(id);
      send(ws, {
        type: 'state',
        me: {
          name: me.name, status: me.status, optedIn: !!me.opted_in,
          step: this.desk.org.steps[me.step].name,
          mustAgree: !!this.desk.org.steps[me.step].mustAgree,
          isLast: me.step === this.desk.last && this.desk.last > 0,
        },
        // Before accepting, staff see only the category, the wait and who was asked.
        offers: this.desk.offersFor(id).map((r) => ({ id: r.id, category: this.desk.org.categories[r.category], trail: missedSteps(this.desk.trail(r)), waitedMs: Date.now() - r.created_at })),
        session: mine ? {
          id: mine.id, customer: mine.customer_name, category: this.desk.org.categories[mine.category] || mine.category,
          description: mine.description, bookingRef: mine.booking_ref, trail: missedSteps(this.desk.trail(mine)), customerOnline: this.customers.has(mine.id),
        } : null,
        iceServers: mine ? this.iceServers : [],
      });
    }
  }

  // ---------------- once a second ----------------
  tick() {
    const now = Date.now();
    const gone = (key, connected, grace) => {
      if (connected) { this.missing.delete(key); return false; }
      if (!this.missing.has(key)) this.missing.set(key, now);
      if (now - this.missing.get(key) < grace) return false;
      this.missing.delete(key);
      return true;
    };
    let waiting = false;
    const open = this.desk.openRequests();
    for (const r of open) {
      if (gone(`c:${r.id}`, this.customers.has(r.id), this.customerGraceMs)) this.desk.finish(r.id, { by: 'customer disconnected', now });
      else if (inSession(r) && gone(`s:${r.id}`, this.staff.has(r.assigned_to), this.staffGraceMs)) this.desk.release(r.id, now);
      else if (r.state === 'routing') waiting = true;
    }
    for (const key of this.missing.keys()) if (!open.some((r) => r.id === key.slice(2))) this.missing.delete(key);
    if (waiting) this.desk.route(now);
  }

  // A phone that loses signal does not say goodbye. If it misses a ping we
  // close its socket ourselves, so routing stops counting on it.
  ping() {
    for (const ws of this.wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }

  close() {
    clearInterval(this.ticker);
    clearInterval(this.pinger);
    this.customers.clear();
    this.staff.clear();
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }
}

const missedSteps = (trail) => trail.filter((t) => t.missed).map(({ name, missed }) => ({ name, missed }));
const inSession = (r) => r.state === 'accepted' || r.state === 'active';
function send(ws, obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}
function parse(raw) {
  try {
    const msg = JSON.parse(raw.toString());
    return msg && typeof msg === 'object' ? msg : null;
  } catch {
    return null;
  }
}
