// desk.js
// The heart of the product: the life of one request for human help.
//
//   routing: step 1 -> step 2 -> ... -> last step -> unavailable
//                 \        |          /                | "Keep trying"
//                  +--- accepted ----+                 +--> step 1 again
//                          |
//                        active -> completed     (cancelled: customer left first)
//
// The steps come from the settings file, so a hotel can end with its manager
// and a software company with its head of support. When a step is reached, the
// people before it can still accept: the circle grows, it does not move.
//
// This file knows nothing about WebSockets or HTTP. It only changes the
// database and calls onChange(), which makes the rules easy to test.

import crypto from 'node:crypto';
import { hash, newSecret } from './db.js';
import { maskCards } from './safety.js';

const clip = (v, max) => maskCards(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, max);

export class Desk {
  constructor(db, org, { isOnline = () => false, mayReturn = () => false, onChange = () => {} } = {}) {
    this.db = db;
    this.org = org;
    this.isOnline = isOnline; // (staffId) => is their dashboard connected right now?
    this.mayReturn = mayReturn; // () => did someone drop a moment ago, so they may be right back?
    this.onChange = onChange;
  }

  get last() { return this.org.steps.length - 1; }
  deadline(step, now) { return now + this.org.steps[step].seconds * 1000; }

  // ---------------- reading ----------------
  request(id) {
    return this.db.prepare('SELECT * FROM requests WHERE org_id = ? AND id = ?').get(this.org.id, id);
  }
  requestByToken(token) {
    return this.db.prepare('SELECT * FROM requests WHERE org_id = ? AND token_hash = ?').get(this.org.id, hash(token));
  }
  staff(id) {
    return this.db.prepare('SELECT * FROM staff WHERE org_id = ? AND id = ? AND active = 1').get(this.org.id, id);
  }
  staffByKey(key) {
    return this.db.prepare('SELECT * FROM staff WHERE org_id = ? AND key_hash = ? AND active = 1').get(this.org.id, hash(key));
  }
  openRequests() {
    return this.db.prepare("SELECT * FROM requests WHERE org_id = ? AND state IN ('routing','accepted','active') ORDER BY created_at").all(this.org.id);
  }
  // The request this person is handling now, if any.
  assignment(staffId) {
    return this.db.prepare("SELECT * FROM requests WHERE org_id = ? AND assigned_to = ? AND state IN ('accepted','active')").get(this.org.id, staffId);
  }

  // Everyone allowed to take this request at its current step, busy or not.
  // "Online" is not enough: they must also be set to available, cover the
  // category, not have declined, and have agreed if their step asks for that.
  reachable(req) {
    const declined = this.declinedBy(req.id);
    return this.db.prepare("SELECT * FROM staff WHERE org_id = ? AND active = 1 AND status = 'available' AND step <= ? ORDER BY step").all(this.org.id, req.step).filter((s) => {
      if (this.org.steps[s.step]?.mustAgree && !s.opted_in) return false;
      const cats = JSON.parse(s.categories);
      if (req.category && cats.length && !cats.includes(req.category)) return false;
      return !declined.has(s.id) && this.isOnline(s.id);
    });
  }
  declinedBy(id) {
    return new Set(this.db.prepare('SELECT staff_id FROM offers WHERE request_id = ? AND declined = 1').all(id).map((r) => r.staff_id));
  }
  eligible(req) {
    return this.reachable(req).filter((s) => !this.assignment(s.id));
  }
  // What a visitor may know BEFORE asking for help. It comes from who is really
  // connected and free, and gives no names or head counts.
  availability() {
    const anyone = this.reachable({ id: '', step: this.last, category: null });
    const free = anyone.filter((s) => !this.assignment(s.id));
    if (free.some((s) => s.step === 0)) return 'now';
    if (free.length) return 'backup';
    return anyone.length ? 'busy' : 'none';
  }
  // What happened at each step so far. "missed" says why the request moved on,
  // so a manager can tell "nobody answered" from "everyone was busy".
  trail(req) {
    const start = this.db.prepare("SELECT MAX(n) n FROM events WHERE request_id = ? AND type IN ('request.created','request.retried','request.released')").get(req.id).n;
    const missed = {};
    for (const e of this.db.prepare("SELECT detail FROM events WHERE request_id = ? AND type = 'step.missed' AND n > ?").all(req.id, start ?? 0)) {
      const [step, why] = e.detail.split(':');
      missed[step] = why;
    }
    const here = req.state === 'routing' && this.reachable(req).some((s) => s.step === req.step);
    return this.org.steps.map((s, i) => ({
      name: s.name,
      missed: missed[i] || (i === req.step && req.state === 'routing' && !here ? 'offline' : null),
      now: i === req.step && here,
    }));
  }
  // Requests to show on one person's dashboard.
  offersFor(staffId) {
    return this.openRequests().filter((r) => r.state === 'routing' && this.eligible(r).some((s) => s.id === staffId));
  }

  // ---------------- customer actions ----------------
  create({ name, category, description, bookingRef } = {}, now = Date.now()) {
    if (!Object.hasOwn(this.org.categories, category)) throw new Error('Please choose what you need help with.');
    const id = crypto.randomUUID();
    const token = newSecret(); // proves "I am the person who made this request"
    this.db.prepare(`INSERT INTO requests
      (id, org_id, token_hash, customer_name, category, description, booking_ref, state, step, step_deadline, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'routing', 0, ?, ?)`)
      .run(id, this.org.id, hash(token), clip(name, 40) || 'Guest', category, clip(description, 500), clip(bookingRef, 40),
        this.deadline(0, now), now);
    this.log('request.created', { requestId: id, detail: category, now });
    this.route(now);
    return { id, token };
  }

  retry(id, now = Date.now()) {
    const ok = this.db.prepare("UPDATE requests SET state = 'routing', step = 0, step_deadline = ?, ended_at = NULL WHERE id = ? AND org_id = ? AND state = 'unavailable'")
      .run(this.deadline(0, now), id, this.org.id).changes === 1;
    if (!ok) return false;
    this.db.prepare('DELETE FROM offers WHERE request_id = ?').run(id); // ask everyone again
    this.log('request.retried', { requestId: id, now });
    this.route(now);
    return true;
  }

  // ---------------- staff actions ----------------
  // Several people can click Accept in the same moment. The UPDATE below is
  // atomic and only matches while the request is still unassigned, so exactly
  // one of them changes a row. Everyone else gets false.
  accept(id, staffId, now = Date.now()) {
    const req = this.request(id);
    if (!req || req.state !== 'routing' || !this.eligible(req).some((s) => s.id === staffId)) return false;
    let won = false;
    try {
      won = this.db.prepare("UPDATE requests SET state = 'accepted', assigned_to = ?, accepted_at = ?, step_deadline = NULL WHERE id = ? AND org_id = ? AND state = 'routing' AND assigned_to IS NULL")
        .run(staffId, now, id, this.org.id).changes === 1;
    } catch (err) {
      if (!/UNIQUE/.test(err.message)) throw err; // unique index: this person already has an open request
    }
    if (won) {
      this.log('request.accepted', { requestId: id, staffId, detail: this.org.steps[req.step].name, now });
      this.route(now);
    }
    return won;
  }

  decline(id, staffId, now = Date.now()) {
    const req = this.request(id);
    if (!req || req.state !== 'routing' || !this.eligible(req).some((s) => s.id === staffId)) return false;
    this.db.prepare('INSERT INTO offers (request_id, staff_id, declined, offered_at) VALUES (?, ?, 1, ?) ON CONFLICT DO UPDATE SET declined = 1').run(id, staffId, now);
    this.log('request.declined', { requestId: id, staffId, now });
    this.route(now);
    return true;
  }

  setStatus(staffId, status) {
    if (!['available', 'away'].includes(status)) return;
    this.db.prepare('UPDATE staff SET status = ? WHERE org_id = ? AND id = ?').run(status, this.org.id, staffId);
    this.log('staff.status', { staffId, detail: status });
    this.route();
  }
  setOptIn(staffId, yes) {
    const done = this.db.prepare('UPDATE staff SET opted_in = ? WHERE org_id = ? AND id = ?').run(yes ? 1 : 0, this.org.id, staffId).changes;
    if (done) this.log('staff.agreed', { staffId, detail: yes ? 'yes' : 'no' });
    this.route();
  }

  // ---------------- session ----------------
  activate(id) {
    if (this.db.prepare("UPDATE requests SET state = 'active' WHERE id = ? AND org_id = ? AND state = 'accepted'").run(id, this.org.id).changes) {
      this.log('session.started', { requestId: id });
      this.onChange();
    }
  }

  // Ends the request in whichever way fits where it was.
  finish(id, { by, resolved = null, now = Date.now() }) {
    const req = this.request(id);
    if (!req) return false;
    const inSession = ['accepted', 'active'].includes(req.state);
    if (!inSession && !['routing', 'unavailable'].includes(req.state)) return false; // already over
    const state = inSession ? 'completed' : req.state === 'unavailable' ? 'unavailable' : 'cancelled';
    this.db.prepare('UPDATE requests SET state = ?, resolved = ?, step_deadline = NULL, ended_at = ? WHERE id = ? AND org_id = ?')
      .run(state, resolved === null ? null : Number(resolved), now, id, this.org.id);
    this.log(inSession ? 'session.ended' : 'request.cancelled', { requestId: id, detail: by, now });
    this.route(now);
    return true;
  }

  // The staff member vanished mid-session: find the customer someone else.
  release(id, now = Date.now()) {
    const req = this.request(id);
    const ok = this.db.prepare("UPDATE requests SET state = 'routing', step = 0, assigned_to = NULL, accepted_at = NULL, step_deadline = ? WHERE id = ? AND org_id = ? AND state IN ('accepted','active')")
      .run(this.deadline(0, now), id, this.org.id).changes === 1;
    if (ok) {
      this.log('request.released', { requestId: id, staffId: req.assigned_to, detail: 'staff disconnected', now });
      this.route(now);
    }
  }

  // ---------------- routing ----------------
  // Looks at every waiting request and moves it on if needed. It is safe to run
  // at any time and any number of times. The deadline is in the database, not in
  // a setTimeout, so a restart does not make the server forget to escalate.
  route(now = Date.now()) {
    for (const waiting of this.openRequests().filter((r) => r.state === 'routing')) {
      let req = waiting;
      let why;
      while (req.step < this.last && (why = this.whyMoveOn(req, now))) {
        // "AND step = ?" makes this safe to repeat: a second run changes nothing.
        this.db.prepare('UPDATE requests SET step = ?, step_deadline = ? WHERE id = ? AND step = ?').run(req.step + 1, this.deadline(req.step + 1, now), req.id, req.step);
        this.log('step.missed', { requestId: req.id, detail: `${req.step}:${why}`, now });
        req = this.request(req.id);
      }
      // At the last step, only give up when time is up or nobody at all is left.
      if (req.step >= this.last && (now >= req.step_deadline || (!this.reachable(req).length && !this.mayReturn(now)))) {
        this.log('step.missed', { requestId: req.id, detail: `${req.step}:${this.whyMoveOn(req, now) || 'offline'}`, now });
        this.db.prepare("UPDATE requests SET state = 'unavailable', step_deadline = NULL, ended_at = ? WHERE id = ?").run(now, req.id);
        this.log('request.unavailable', { requestId: req.id, now });
        continue;
      }
      for (const s of this.eligible(req)) {
        const first = this.db.prepare('INSERT INTO offers (request_id, staff_id, offered_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(req.id, s.id, now).changes;
        if (first) this.log('request.offered', { requestId: req.id, staffId: s.id, detail: this.org.steps[req.step].name, now });
      }
    }
    this.onChange();
  }

  // Should this request leave its current step? Returns the reason, or null.
  // A step where nobody can be reached is skipped at once, so the customer never
  // waits for an empty chair, unless someone just blinked out.
  whyMoveOn(req, now) {
    const here = this.reachable(req).filter((s) => s.step === req.step);
    if (!here.length) {
      if (this.mayReturn(now) && now < req.step_deadline) return null;
      const declined = this.declinedBy(req.id);
      return this.db.prepare('SELECT id FROM staff WHERE org_id = ? AND step = ? AND active = 1').all(this.org.id, req.step).some((s) => declined.has(s.id)) ? 'declined' : 'offline';
    }
    if (now < req.step_deadline) return null;
    return here.every((s) => this.assignment(s.id)) ? 'busy' : 'no_answer';
  }

  log(type, { requestId = null, staffId = null, detail = null, now = Date.now() } = {}) {
    this.db.prepare('INSERT INTO events (org_id, request_id, staff_id, type, detail, at) VALUES (?, ?, ?, ?, ?, ?)').run(this.org.id, requestId, staffId, type, detail, now);
  }
}
