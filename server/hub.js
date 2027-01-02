// hub.js
// Live connections. Each customer and each staff member has one WebSocket.
// The hub sends everyone their current state and passes chat and WebRTC setup
// messages between the two people in a session, and only those two.

import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { cleanLanguage, helperId } from './desk.js';
import { BY_LINK, ON_ASK, hash } from './db.js';
import { cleanSubscription } from './push.js';
import { RateLimit, cookie, maskCards, pinOk, sameOrigin } from './safety.js';
import { Later } from './later.js';

const REPLACED = 4001; // opened somewhere else
const DENIED = 4003; // bad key or token

export class Hub {
  constructor(desk, { accounts = null, iceServers = [], tickMs = 1000, customerGraceMs = 45000, waitGraceMs = 240000, holderGraceMs = 60000, remindMs = 120000, directMs = 60000, staffGraceMs = 30000, returnMs = 8000, notify = {}, pusher = null, ringMs = 4000, testMs = 5000, linkBase = () => '' } = {}) {
    this.desk = desk;
    this.accounts = accounts;
    this.iceServers = iceServers;
    this.customerGraceMs = customerGraceMs; // during a call
    this.waitGraceMs = waitGraceMs; // while waiting: phones cut the connection when you switch to another app
    this.holderGraceMs = holderGraceMs; // how long a line waits for a person who dropped out
    this.directMs = directMs; // how long someone who came back rings for one person
    this.remindMs = remindMs; // so nobody in a line is forgotten
    this.closing = new Set(); // customers who closed the page, not just left it for a moment
    this.staffGraceMs = staffGraceMs;
    this.inviteGraceMs = Math.min(staffGraceMs, 10000);
    this.customers = new Map(); // request id -> socket
    this.staff = new Map(); // staff id -> socket
    this.invited = new Map(); // invite token hash -> socket of someone who opened a link
    this.links = new Map(); // invite token hash -> its address, for the Copy button. Only in memory.
    this.captions = new Map(); // request id -> who switched captions off: { staff, customer }
    this.history = new Map(); // request id -> chat so far, for people joining. desk.keep() saves it for later.
    this.notify = notify;
    this.pusher = pusher;
    this.ringMs = ringMs;
    this.testMs = testMs;
    this.rung = new Map(); // "request id:staff id" -> when their phone last rang
    this.codes = new Map(); // short code -> who it connects a phone for. Only in memory.
    this.linkBase = linkBase;
    this.askLimit = new RateLimit(5, 10 * 60_000); // so nobody's inbox gets flooded
    this.later = new Later(desk);
    this.mailLimit = new RateLimit(20, 10 * 60_000);
    this.missing = new Map(); // "c:id" or "s:id" -> when we first noticed they were gone
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    desk.isOnline = (id) => this.staff.has(id);
    // Wi-Fi blinks, and after a server restart everybody needs a moment to
    // reconnect. Without this, a waiting customer would be told "nobody is here".
    this.lastDrop = Date.now();
    desk.mayReturn = (now) => now - this.lastDrop < returnMs;
    desk.onChange = () => this.push();
    this.ticker = setInterval(() => this.tick(), tickMs);
    const clean = () => { desk.forgetOld(); this.later.forget(); accounts?.forget(); };
    clean();
    this.cleaner = setInterval(clean, 60 * 60_000);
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
      if (msg?.invite) return this.greetInvited(ws, hash(msg.invite));
      let session = null;
      ws.session = null;
      const person = msg?.staffKey ? this.desk.staffByKey(msg.staffKey)
        : msg?.me && sameOrigin(http) ? (session = this.accounts?.session(cookie(http, 'staff')))?.person
        // The shared PIN is for the demo. It ends when the company has real accounts.
        : msg?.staffId && !this.desk.managed() && pinOk(http, msg.pin) ? this.desk.staff(String(msg.staffId)) : null;
      const req = msg?.requestToken ? this.desk.requestByToken(msg.requestToken) : null;
      // Keys and tokens are 24 random bytes, so guessing one is not realistic.
      if ((!person && !req) || person?.step === BY_LINK) return ws.close(DENIED, 'Not recognised');
      ws.session = session?.keyHash;
      if (person) this.join(ws, this.staff, person.id, (m) => this.fromStaff(person.id, m), msg.staffKey ? hash(msg.staffKey) : null);
      else this.join(ws, this.customers, req.id, (m) => this.fromCustomer(req.id, m));
    });
  }

  // Signed out, removed, or a new password: the open dashboard closes at once.
  // Without a session, every dashboard and phone of this person.
  kick(staffId, session = null) {
    const ws = this.staff.get(staffId);
    if (ws && (!session || ws.session === session)) ws.close(DENIED, 'Signed out');
  }
  // The demo ends: everyone who came in with the PIN has to sign in for real.
  endDemo() {
    for (const ws of this.staff.values()) if (!ws.session) ws.close(DENIED, 'Sign in with your own account');
  }

  // Someone opened an escalation link. Until the customer is handed to them they
  // only see the note. They cannot hear or see the call.
  greetInvited(ws, tokenHash) {
    const inv = this.desk.invite(tokenHash);
    if (!inv) return ws.close(DENIED, 'Not recognised');
    const me = helperId(inv.id);
    if (inv.taken_invite === tokenHash && this.desk.assignment(me)) return this.join(ws, this.staff, me, (m) => this.fromStaff(me, m));
    this.join(ws, this.invited, tokenHash, (m) => {
      if (m.type === 'join') this.desk.take(tokenHash, m.name);
      if (m.type === 'leave' && this.desk.invite(tokenHash).taken_invite === tokenHash) this.desk.untake(inv.id);
    });
  }

  join(ws, map, id, handle, keyHash = null) {
    ws.keyHash = keyHash; // which phone this is, if it is one
    map.get(id)?.close(REPLACED, 'Opened somewhere else');
    map.set(id, ws);
    const chatLimit = new RateLimit(10, 5000);
    const captionLimit = new RateLimit(80, 5000);
    ws.on('message', (raw) => {
      const msg = parse(raw);
      if (!msg || map.get(id) !== ws) return;
      if (msg.type === 'chat' && !chatLimit.allow('x')) return send(ws, { type: 'notice', text: 'Too many messages. Wait a few seconds.' });
      if (['caption', 'translation'].includes(msg.type) && !captionLimit.allow('x')) return;
      handle(msg);
    });
    ws.on('close', () => {
      if (map.get(id) !== ws) return; // an old socket that was replaced
      map.delete(id);
      if (map === this.staff) this.lastDrop = Date.now();
      this.desk.route();
    });
    if (map === this.customers) this.closing.delete(id); // a refresh: they are back
    this.desk.route(); // someone new may change who is reachable; also pushes state
    // After a refresh, or for the person who takes over: the chat so far.
    const req = map === this.customers ? this.desk.request(id) : map === this.staff ? this.desk.assignment(id) : null;
    if (req && inSession(req) && this.history.has(req.id)) send(ws, { type: 'history', items: this.chatFor(req.id, map === this.customers ? null : id) });
  }

  // ---------------- messages ----------------
  fromCustomer(id, msg) {
    const req = this.desk.request(id);
    if (msg.type === 'closing') this.closing.add(id);
    else if (msg.type === 'leave') this.desk.finish(id, { by: 'customer' });
    else if (msg.type === 'retry') this.desk.retry(id);
    else if (inSession(req)) {
      if (msg.type === 'ready') this.desk.activate(id);
      this.pass(msg, this.customers.get(id), this.staff.get(req.assigned_to), req, null);
    }
  }

  fromStaff(id, msg) {
    if (msg.type === 'status') return this.desk.setStatus(id, msg.status);
    if (msg.type === 'photo') {
      if (this.desk.staff(id).step === BY_LINK) return;
      if (!this.askLimit.allow(`photo:${id}`)) return send(this.staff.get(id), { type: 'toast', text: 'Too many tries. Please wait a few minutes.' });
      if (!this.desk.setPhoto(id, msg.jpeg)) send(this.staff.get(id), { type: 'toast', text: 'That photo could not be used. Try another one.' });
      return this.push();
    }
    if (msg.type === 'opt_in') return this.desk.setOptIn(id, msg.yes === true);
    if (msg.type.startsWith?.('phone_')) return this.fromPhone(id, msg);
    if (msg.type === 'decline') return this.desk.decline(String(msg.id), id);
    if (msg.type === 'unhold') return this.desk.unhold(String(msg.id), id);
    if (msg.type === 'hold') {
      if (this.desk.hold(String(msg.id), id)) this.tellOthers(String(msg.id), id);
      else send(this.staff.get(id), { type: 'notice', text: 'That request was already taken or closed.' });
      return;
    }
    if (msg.type === 'later_send') return this.sendLater(id, msg);
    if (msg.type === 'later_done') return this.later.close(String(msg.id), id);
    // A colleague in a call picked me.
    if (msg.type === 'ask_take') {
      if (this.desk.takeAsk(String(msg.id), id)) this.tellAsked(String(msg.id), id);
      else send(this.staff.get(id), { type: 'toast', text: 'Someone is already helping' });
      return;
    }
    if (msg.type === 'ask_decline') return this.desk.declineAsk(String(msg.id), id);
    if (msg.type === 'ask_leave') return this.desk.stopHelping(id);
    if (msg.type === 'accept') {
      // Starting someone from my own line is no news: the others already know.
      const wasMine = this.desk.request(String(msg.id))?.state === 'held';
      if (this.desk.accept(String(msg.id), id)) { if (!wasMine) this.tellOthers(String(msg.id), id); }
      else send(this.staff.get(id), { type: 'notice', text: 'That request was already taken or closed.' });
      return;
    }
    // Everything below only works on the request the DATABASE says is theirs.
    // The browser never gets to name which session it is talking to.
    const req = this.desk.assignment(id);
    if (!req) return;
    if (msg.type === 'end') this.desk.finish(req.id, { by: 'staff', resolved: msg.resolved === true, needsTime: msg.needsTime === true });
    else if (msg.type === 'block') {
      if (this.desk.staff(id).step === BY_LINK) return;
      if (this.desk.block(id, { network: msg.network === true })) send(this.staff.get(id), { type: 'toast', text: 'Blocked. You can undo this on the Activity page.' });
    } else if (msg.type === 'escalate') this.escalate(id, msg);
    else if (msg.type === 'escalate_cancel') { if (this.desk.closeEscalation(req.id)) this.push(); }
    else if (msg.type === 'hand_over') {
      const esc = this.desk.escalation(req.id);
      if (!this.helperHere(esc)) return send(this.staff.get(id), { type: 'notice', text: 'They lost connection. Wait a moment, or ask someone else.' });
      const to = this.desk.handOver(id);
      if (!to) return;
      send(this.staff.get(id), { type: 'toast', text: `${to.name} is with the customer now.` });
      // Someone from the list is connected already, so give them the chat so far here.
      if (this.history.has(req.id)) send(this.staff.get(to.id), { type: 'history', items: this.chatFor(req.id, to.id) });
    } else this.pass(msg, this.staff.get(id), this.customers.get(req.id), req, id);
  }

  // ---------------- phones ----------------
  fromPhone(staffId, msg) {
    const ws = this.staff.get(staffId);
    if (msg.type === 'phone_code') {
      for (const [c, v] of this.codes) if (v.staffId === staffId || v.until < Date.now()) this.codes.delete(c);
      const code = String(crypto.randomInt(1_000_000)).padStart(6, '0');
      this.codes.set(code, { staffId, until: Date.now() + 10 * 60_000 });
      return send(ws, { type: 'phone_code', code });
    }
    const phone = ws.keyHash && this.desk.phone(ws.keyHash);
    if (!phone) return;
    if (msg.type === 'phone_push') {
      const sub = cleanSubscription(msg.subscription);
      if (!sub) return send(ws, { type: 'toast', text: 'This phone could not turn on alerts.' });
      this.desk.setPush(phone.key_hash, sub);
    } else if (msg.type === 'phone_remove') this.desk.removePhone(phone.key_hash);
    else if (msg.type === 'phone_test' && phone.push && this.askLimit.allow(`test:${staffId}`)) {
      setTimeout(() => this.sendTo(phone, { title: 'Alerts work', body: 'This is how a request will reach you.', tag: 'test' }), this.testMs).unref();
    }
  }
  // A code works once and for ten minutes.
  useCode(code) {
    const found = this.codes.get(String(code));
    this.codes.delete(String(code));
    return found && found.until > Date.now() && this.desk.staff(found.staffId) ? this.desk.addPhone(found.staffId) : null;
  }
  async sendTo(phone, message, options) {
    const push = phone.push;
    const result = await this.pusher.send(JSON.parse(push), message, options);
    if (result === 'gone' && this.wss && !this.closed && this.desk.phone(phone.key_hash)?.push === push) this.desk.setPush(phone.key_hash, null);
  }
  // Someone took it: tell the others who, so nobody keeps looking for a phone or
  // wonders. On phones it takes the place of the ringing alert.
  tellOthers(requestId, winnerId) {
    const r = this.desk.request(requestId);
    const topic = this.desk.org.categories[r.category] || r.category;
    const title = `${this.desk.staff(winnerId).name} picked it up`;
    for (const id of this.desk.othersAsked(requestId, winnerId)) {
      if (!this.desk.assignment(id)) send(this.staff.get(id), { type: 'toast', text: `${title}: ${topic}` });
      if (!this.rung.has(`${requestId}:${id}`)) continue; // their phone never rang for this
      for (const phone of this.desk.ringable(id)) this.sendTo(phone, { title, body: `${topic}. Nothing to do.`, tag: requestId, at: Date.now(), quiet: true }, { seconds: 300, topic: requestId.replace(/-/g, '') });
    }
  }

  // Is the person who will take over still connected?
  helperHere(esc) {
    return !!esc && (esc.taken_by?.startsWith('esc-') ? this.invited.has(esc.taken_invite) : this.staff.has(esc.taken_by));
  }
  // Several people may be picked. The first one in gets it, the rest stop ringing.
  tellAsked(escalationId, winnerId) {
    const r = this.desk.request(this.desk.helping(winnerId).request_id);
    const topic = this.desk.org.categories[r.category] || r.category;
    const title = `${this.desk.staff(winnerId).name} picked it up`;
    for (const i of this.desk.invites(escalationId)) {
      if (!i.staff_id || i.staff_id === winnerId || i.delivery === 'declined' || this.desk.busy(i.staff_id)) continue;
      send(this.staff.get(i.staff_id), { type: 'toast', text: `${title}: ${topic}` });
      if (!this.rung.has(`${escalationId}:${i.staff_id}`)) continue;
      for (const phone of this.desk.ringable(i.staff_id)) this.sendTo(phone, { title, body: `${topic}. Nothing to do.`, tag: escalationId, at: Date.now(), quiet: true }, { seconds: 300, topic: escalationId.replace(/-/g, '') });
    }
  }

  // Ring everyone who may answer, again and again, until someone accepts. It also
  // stops when they decline or switch off, and when the customer leaves or the
  // last step runs out of time.
  // Only the topic is sent, because alerts show on a locked screen.
  ring(now) {
    const waiting = this.desk.openRequests().filter((r) => r.state === 'routing');
    const still = new Set();
    for (const r of waiting) {
      for (const s of this.desk.eligible(r)) {
        const key = `${r.id}:${s.id}`;
        still.add(key);
        if (now - (this.rung.get(key) || 0) < this.ringMs) continue;
        this.rung.set(key, now);
        for (const phone of this.desk.ringable(s.id)) this.sendTo(phone, { title: 'Someone needs help', body: `${this.desk.org.categories[r.category] || r.category}. Tap to answer.`, tag: r.id, at: now }, { seconds: 10, topic: r.id.replace(/-/g, '') });
      }
    }
    // People a colleague picked ring in exactly the same way.
    for (const e of this.desk.openEscalations().filter((x) => x.state === 'open')) {
      const r = this.desk.request(e.request_id);
      for (const i of this.desk.invites(e.id)) {
        if (!i.staff_id || !this.desk.asksFor(i.staff_id).some((a) => a.id === e.id)) continue;
        const key = `${e.id}:${i.staff_id}`;
        still.add(key);
        if (now - (this.rung.get(key) || 0) < this.ringMs) continue;
        this.rung.set(key, now);
        for (const phone of this.desk.ringable(i.staff_id)) this.sendTo(phone, { title: `${this.desk.staff(e.asked_by)?.name} needs your help`, body: `${this.desk.org.categories[r.category] || r.category}. Tap to answer.`, tag: e.id, at: now }, { seconds: 10, topic: e.id.replace(/-/g, '') });
      }
    }
    // A quiet reminder for whoever is free but still has someone in their line.
    for (const r of this.desk.openRequests().filter((x) => x.state === 'held')) {
      const key = `held:${r.id}`;
      still.add(key);
      // Someone who came back through a link of ours rings like a new request.
      if (this.desk.assignment(r.held_by) || now - (this.rung.get(key) || (r.direct ? 0 : r.held_at)) < (r.direct ? this.ringMs : this.remindMs)) continue;
      this.rung.set(key, now);
      for (const phone of this.desk.ringable(r.held_by)) this.sendTo(phone, { title: r.direct ? 'Your customer is back' : 'Someone is waiting in your line', body: `${this.desk.org.categories[r.category] || r.category}. Tap to start.`, tag: r.id, at: now }, { seconds: 60 });
    }
    for (const key of this.rung.keys()) if (!still.has(key)) this.rung.delete(key);
  }

  // ---------------- promises after a call ----------------
  laterLink(f) {
    return `${this.linkBase()}/help#again=${f.token}`;
  }
  // The three emails a customer can get. Each needs something they asked for.
  mailLater(kind, f) {
    const org = this.desk.org, req = this.desk.request(f.request_id);
    return this.notify.later(f.email, { kind, brand: org.name, from: this.later.owner(f)?.name || org.name, note: f.note, link: this.laterLink(f), at: f.call_at, zone: f.zone, language: req.language || org.language });
  }
  sendLater(staffId, msg) {
    const say = (text) => send(this.staff.get(staffId), { type: 'toast', text });
    if (!this.notify.hasEmail) return say('Email is not set up. Copy the link instead.');
    if (!this.mailLimit.allow(staffId)) return say('Too many emails. Please wait a few minutes.');
    const f = this.later.sent(String(msg.id), staffId, msg.note);
    if (!f) return say('Write a short note first.');
    this.mailLater(f.kind === 'call' ? 'call' : 'news', f)
      .then(() => say('Email sent'))
      .catch((err) => { console.error('[later] email failed:', err.message); this.later.unsent(f.id); say('The email could not be sent. Try again, or copy the link.'); });
  }
  thanked(f, changed) {
    if (changed) send(this.staff.get(f.staff_id), { type: 'toast', text: 'Your customer says it works now. Well done.' });
  }
  remindCalls(now) {
    for (const f of this.later.due(now)) {
      const topic = this.desk.org.categories[this.desk.request(f.request_id).category] || '';
      const owner = this.later.owner(f);
      for (const s of owner ? [owner] : this.desk.team().map((p) => this.desk.staff(p.id)).filter((p) => p.status === 'available' && p.step !== ON_ASK)) {
        send(this.staff.get(s.id), { type: 'toast', text: `A call you promised starts soon: ${topic}`, loud: true });
        for (const phone of this.desk.ringable(s.id)) this.sendTo(phone, { title: 'A call you promised starts soon', body: `${topic}. Tap to open.`, tag: f.id, at: now }, { seconds: 600 });
      }
    }
  }

  escalate(staffId, msg) {
    const say = (text) => send(this.staff.get(staffId), { type: 'notice', text });
    if (!this.askLimit.allow(staffId)) return say('You have asked several times already. Wait a few minutes.');
    const slack = msg.slack === true && !!this.notify.hasSlack;
    const asked = this.desk.escalate(staffId, { note: msg.note, to: msg.to, slack });
    if (!asked) return say('Write a short note and choose at least one person.');
    const org = this.desk.org;
    for (const l of asked.links) {
      const link = `${this.linkBase()}/join#invite=${l.token}`;
      this.links.set(l.tokenHash, link);
      const invite = { brand: org.name, from: this.desk.staff(staffId).name, category: org.categories[asked.req.category] || asked.req.category, note: asked.note, link, language: org.language, minutes: Math.round((org.escalation?.seconds || 300) / 60) };
      if (['link', 'ring'].includes(l.channel)) continue;
      if (l.channel === 'email' && !this.notify.hasEmail) { this.desk.delivered(l.tokenHash, 'copy'); continue; }
      (l.channel === 'slack' ? this.notify.slack(invite) : this.notify.email(l.email, invite))
        .then(() => this.desk.delivered(l.tokenHash, 'sent'))
        .catch((err) => { console.error(`[escalation] ${l.channel} failed:`, err.message); this.desk.delivered(l.tokenHash, 'failed'); });
    }
    this.ring(Date.now()); // at once, not at the next tick
    this.push();
  }

  // The chat as one person should see it. Staff see their own side on the right.
  chatFor(requestId, staffId) {
    return (this.history.get(requestId) || []).map((h) => ({ id: h.id, translation: (staffId ? !!h.by : !h.by) ? null : h.translation || null, text: h.text, at: h.at, spoken: !!h.spoken, mine: staffId ? !!h.by : !h.by, name: h.by && h.by !== staffId ? h.name : null }));
  }

  // ---------------- live captions ----------------
  // One computer in the call writes down both voices. Staff first, because they
  // are more often on a computer. Nobody can do it from a phone.
  captionState(req) {
    const off = this.captions.get(req.id) || {};
    const staff = this.staff.get(req.assigned_to), customer = this.customers.get(req.id);
    const writer = staff?.canCaption ? staff : customer?.canCaption ? customer : null;
    return { on: !off.staff && !off.customer, offByCustomer: !!off.customer, writer };
  }
  captionView(req, ws) {
    const { on, offByCustomer, writer } = this.captionState(req);
    return { on, offByCustomer, possible: !!writer, write: on && writer === ws };
  }
  caption(msg, from, to, req, staffId) {
    const { on, writer } = this.captionState(req);
    if (!on || writer !== from || !['me', 'them'].includes(msg.who)) return;
    const text = maskCards(String(msg.text || '').trim()).slice(0, 600);
    if (!text) return;
    const byStaff = (msg.who === 'me') === !!staffId;
    const id = !msg.final ? null : this.remember(req.id, { by: byStaff ? req.assigned_to : null, name: byStaff ? this.desk.staff(req.assigned_to).name : null, text, spoken: true });
    const out = { type: 'caption', id, text, final: !!msg.final };
    send(from, { ...out, mine: msg.who === 'me' });
    send(to, { ...out, mine: msg.who === 'them' });
  }
  remember(requestId, item) {
    const id = (this.lastId = (this.lastId || 0) + 1);
    const row = this.desk.keep(this.desk.request(requestId), item);
    this.history.set(requestId, [...(this.history.get(requestId) || []), { ...item, id, row, at: Date.now() }].slice(-600));
    // The people who were asked read along, so the right one can decide to join.
    if (this.desk.escalation(requestId)) this.push();
    return id;
  }

  // ---------------- translation ----------------
  // Again one computer works for both, staff first. The words stay in the call.
  languageView(req, ws) {
    const staffWs = this.staff.get(req.assigned_to), customerWs = this.customers.get(req.id);
    const staff = staffWs?.language || this.desk.org.language || 'en';
    const customer = req.language || this.desk.org.language || 'en';
    const worker = staffWs?.canTranslate ? staffWs : customerWs?.canTranslate ? customerWs : null;
    const [mine, theirs] = ws === staffWs ? [staff, customer] : [customer, staff];
    const needed = staff.split('-')[0] !== customer.split('-')[0];
    return { mine, theirs, needed, possible: !!worker, work: needed && worker === ws };
  }
  translation(msg, from, to, req, staffId) {
    if (!this.languageView(req, from).work) return;
    const item = (this.history.get(req.id) || []).find((h) => h.id === msg.id);
    const text = maskCards(String(msg.text || '').trim()).slice(0, 2000);
    if (!item || item.translation || !text) return;
    item.translation = text;
    this.desk.keepTranslation(item.row, text);
    // Only the person who needs it gets it.
    send(!!item.by === !!staffId ? to : from, { type: 'translation', id: item.id, text });
  }

  pass(msg, from, to, req, staffId) {
    if (msg.type === 'caption') return this.caption(msg, from, to, req, staffId);
    if (msg.type === 'translation') return this.translation(msg, from, to, req, staffId);
    if (msg.type === 'language') {
      if (!cleanLanguage(msg.code)) return;
      if (staffId) from.language = msg.code;
      else this.desk.setLanguage(req.id, msg.code);
      return this.push();
    }
    if (msg.type === 'able') {
      if ('caption' in msg) from.canCaption = msg.caption === true;
      if ('translate' in msg) from.canTranslate = msg.translate === true;
      return this.push();
    }
    if (msg.type === 'captions') {
      // Each side has its own switch, so staff cannot undo a customer's "off".
      this.captions.set(req.id, { ...this.captions.get(req.id), [staffId ? 'staff' : 'customer']: msg.on !== true });
      return this.push();
    }
    if (msg.type === 'chat') {
      const text = maskCards(String(msg.text || '').trim()).slice(0, 1000);
      if (!text) return;
      if (to?.readyState !== WebSocket.OPEN) return send(from, { type: 'notice', text: 'Not sent: the other person is reconnecting.' });
      const id = this.remember(req.id, { by: staffId, name: staffId ? this.desk.staff(staffId).name : null, text });
      send(to, { type: 'chat', id, text });
      send(from, { type: 'chat', id, text, mine: true }); // echo = it really was sent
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
        line: r.state === 'held' ? { name: this.desk.staff(r.held_by)?.name, place: this.desk.line(r.held_by).findIndex((x) => x.id === r.id) + 1 } : null,
        helperId: inSession(r) ? r.assigned_to : null,
        needsTime: !!r.needs_time,
        helperOnline: inSession(r) && this.staff.has(r.assigned_to),
        iceServers: inSession(r) ? this.iceServers : [],
        captions: inSession(r) ? this.captionView(r, ws) : null,
        languages: inSession(r) ? this.languageView(r, ws) : null,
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
          byLink: me.step === BY_LINK,
          canRing: this.desk.ringable(id).length > 0,
          thisPhone: ws.keyHash && this.desk.phone(ws.keyHash) ? (this.desk.phone(ws.keyHash).push ? 'alerts' : 'quiet') : null,
          step: me.job || this.desk.stepName(me),
          onlyAsked: me.step === ON_ASK,
          photo: this.desk.myPhoto(id),
          mustAgree: !!this.desk.org.steps[me.step]?.mustAgree,
          isLast: me.step === this.desk.last && this.desk.last > 0,
        },
        // Before accepting, staff see only the category, the wait and who was asked.
        offers: this.desk.offersFor(id).map((r) => ({ id: r.id, category: this.desk.org.categories[r.category], trail: missedSteps(this.desk.trail(r)), waitedMs: Date.now() - r.created_at })),
        // In a call nothing rings, but they can see who waits and hold them.
        waiting: mine && me.step !== BY_LINK ? this.desk.waitingFor(id).map((r) => ({ id: r.id, category: this.desk.org.categories[r.category], waitedMs: Date.now() - r.created_at })) : [],
        line: this.desk.line(id).map((r) => ({ id: r.id, category: this.desk.org.categories[r.category], waitedMs: Date.now() - r.created_at, back: !!r.direct })),
        later: this.later.listFor(id).map((f) => {
          const r = this.desk.request(f.request_id);
          return { id: f.id, kind: f.kind, at: f.call_at, asked: f.created_at, sent: f.sent_at, email: f.email, link: this.laterLink(f), customer: r.customer_name, topic: this.desk.org.categories[r.category] || r.category, about: r.description, shared: !this.later.owner(f) };
        }),
        canEmail: !!this.notify.hasEmail,
        session: mine ? {
          id: mine.id, customer: mine.customer_name, category: this.desk.org.categories[mine.category] || mine.category,
          description: mine.description, bookingRef: mine.booking_ref, trail: missedSteps(this.desk.trail(mine)), customerOnline: this.customers.has(mine.id),
          handover: this.desk.handoverNote(id), escalation: this.escalationView(mine.id),
        } : null,
        iceServers: mine ? this.iceServers : [],
        captions: mine ? this.captionView(mine, ws) : null,
        languages: mine ? this.languageView(mine, ws) : null,
        // Colleagues who picked me, and the call I am about to be brought into.
        asks: this.desk.asksFor(id).map((e) => ({ id: e.id, ...this.askView(e), chat: this.chatFor(e.request_id, id).slice(-100) })),
        helping: this.helpingView(id),
        helpers: mine && me.step !== BY_LINK ? {
          people: this.desk.colleagues(id).map((p) => ({ id: p.id, name: p.name, label: p.role || p.step, now: p.now, email: !!p.email && !!this.notify.hasEmail })),
          slack: !!this.notify.hasSlack,
        } : null,
      });
    }
    for (const [tokenHash, ws] of this.invited) {
      const inv = this.desk.invite(tokenHash);
      const mine = inv.taken_invite === tokenHash;
      const req = this.desk.request(inv.request_id);
      const state = inv.state === 'open' ? 'open' : inv.state === 'ready' ? (mine ? 'ready' : 'taken')
        : inv.state !== 'done' ? 'over' : !mine ? 'taken' : this.desk.assignment(helperId(inv.id)) ? 'yours' : 'over';
      const live = state === 'open' || state === 'ready';
      send(ws, {
        type: 'invite', state, brand: this.desk.org.name, needsName: !inv.name,
        from: this.desk.staff(inv.asked_by)?.name || 'A colleague',
        category: live ? this.desk.org.categories[req.category] || req.category : '', note: live ? inv.note : '',
        chat: state === 'ready' ? this.chatFor(req.id, helperId(inv.id)) : [],
      });
    }
  }

  askView(esc) {
    const req = this.desk.request(esc.request_id);
    return { from: this.desk.staff(esc.asked_by)?.name || 'A colleague', category: this.desk.org.categories[req.category] || req.category, note: esc.note, waitedMs: Date.now() - esc.created_at };
  }
  helpingView(staffId) {
    const esc = this.desk.helping(staffId);
    return esc ? { ...this.askView(esc), chat: this.chatFor(esc.request_id, staffId) } : null;
  }
  escalationView(requestId) {
    const esc = this.desk.escalation(requestId);
    if (!esc) return null;
    return {
      state: esc.state, note: esc.note, waitedMs: Date.now() - esc.created_at,
      helper: esc.state === 'ready' ? this.desk.staff(esc.taken_by)?.name : null,
      invites: this.desk.invites(esc.id).map((i) => ({ name: i.name || 'Slack', label: i.name ? i.label : '', delivery: i.delivery, link: ['ringing', 'declined'].includes(i.delivery) ? null : this.links.get(i.token_hash) || null })),
    };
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
    let held = false;
    const open = this.desk.openRequests();
    for (const r of open) {
      if (gone(`c:${r.id}`, this.customers.has(r.id), this.closing.has(r.id) ? Math.min(10000, this.customerGraceMs) : inSession(r) ? this.customerGraceMs : this.waitGraceMs)) this.desk.finish(r.id, { by: 'customer disconnected', now });
      else if (inSession(r) && gone(`s:${r.id}`, this.staff.has(r.assigned_to), this.staffGraceMs)) this.desk.release(r.id, now);
      else if (r.state === 'routing') waiting = true;
      else if (r.state === 'held') {
        held = true;
        // They came for one person, who does not answer: ask everyone.
        if (r.direct && !this.desk.assignment(r.held_by) && now - r.held_at > this.directMs) { this.desk.unhold(r.id, r.held_by, now); continue; }
        if (gone(`h:${r.id}`, this.staff.has(r.held_by) || this.desk.ringable(r.held_by).length > 0, this.holderGraceMs)) this.desk.unhold(r.id, r.held_by, now);
      }
    }
    for (const key of this.missing.keys()) if (!key.startsWith('e:') && !open.some((r) => r.id === key.slice(2))) this.missing.delete(key);
    for (const e of this.desk.openEscalations()) {
      if (e.state === 'open' && now >= e.expires_at) {
        this.desk.closeEscalation(e.request_id, 'expired');
        send(this.staff.get(e.asked_by), { type: 'notice', text: 'Nobody could join in time. You can ask again.' });
        this.push();
      } else if (e.state === 'ready' && !this.helperHere(e)) {
        // Allow a blink, as everywhere else, before offering the place again.
        const since = this.missing.get(`e:${e.id}`) ?? now;
        this.missing.set(`e:${e.id}`, since);
        if (now - since >= this.inviteGraceMs) { this.missing.delete(`e:${e.id}`); this.desk.untake(e.id, now); }
      } else this.missing.delete(`e:${e.id}`);
    }
    for (const id of this.closing) if (!open.some((r) => r.id === id)) this.closing.delete(id);
    for (const id of this.captions.keys()) if (!open.some((r) => r.id === id)) this.captions.delete(id);
    for (const id of this.history.keys()) if (!open.some((r) => r.id === id)) this.history.delete(id);
    this.remindCalls(now);
    if (waiting) this.desk.route(now);
    if (waiting || held || this.rung.size || this.desk.openEscalations().length) this.ring(now);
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
    this.closed = true;
    clearInterval(this.cleaner);
    clearInterval(this.ticker);
    clearInterval(this.pinger);
    this.customers.clear();
    this.staff.clear();
    this.invited.clear();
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
