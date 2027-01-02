// desk.js
// The heart of the product: the life of one request for human help.
//
//   routing: step 1 -> step 2 -> ... -> last step -> unavailable
//                 \        |          /                | "Keep trying"
//                  +--- accepted ----+                 +--> step 1 again
//                          |
//                        active -> completed     (cancelled: customer left first)
//
// The steps come from the settings file, so one company can end with its team lead
// and a software company with its head of support. When a step is reached, the
// people before it can still accept: the circle grows, it does not move.
//
// This file knows nothing about WebSockets or HTTP. It only changes the
// database and calls onChange(), which makes the rules easy to test.

import crypto from 'node:crypto';
import { hash, isEmail, newSecret, BY_LINK, ON_ASK } from './db.js';
import { maskCards } from './safety.js';

export const helperId = (escalationId) => `esc-${escalationId}`;
export const cleanLanguage = (code) => (/^[a-z]{2}(-[A-Z][a-z]{3})?$/.test(code) ? code : null);
// These people are managed on the admin page, not in the settings file.
const byHand = (id) => id.startsWith('new-') || id.startsWith('ask-');
const DAY = 24 * 60 * 60_000;
// Conversations are only saved for customers who agreed to this version of the
// terms or a newer one. Before it, the terms promised to delete them.
const SAVES_FROM = '2026-12-31';
const clip = (v, max) => maskCards(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, max);

export class Desk {
  constructor(db, org, { isOnline = () => false, mayReturn = () => false, onChange = () => {} } = {}) {
    this.db = db;
    this.org = org;
    this.isOnline = isOnline; // (staffId) => is their dashboard connected right now?
    this.mayReturn = mayReturn; // () => did someone drop a moment ago, so they may be right back?
    this.onChange = onChange;
    this.managed = () => false; // does this company have real accounts? accounts.js answers this
  }

  get last() { return this.org.steps.length - 1; }
  // When a step's time is up. The last step also keeps going until the customer
  // has waited "waitSeconds" in total, because empty steps before it were skipped.
  deadline(step, now, start = now) {
    const own = now + this.org.steps[step].seconds * 1000;
    return step === this.last ? Math.max(own, start + (this.org.waitSeconds || 0) * 1000) : own;
  }
  // When the customer began this wait: the request, or the last time it started over.
  waitingSince(id) {
    return this.db.prepare("SELECT MAX(at) at FROM events WHERE request_id = ? AND type IN ('request.created','request.retried','request.released','request.unheld')").get(id).at;
  }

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
    const phone = this.db.prepare('SELECT staff_id FROM phones WHERE org_id = ? AND key_hash = ?').get(this.org.id, hash(key));
    if (phone) return this.staff(phone.staff_id);
    if (this.managed()) return undefined; // the old private links end when real accounts begin
    return this.db.prepare('SELECT * FROM staff WHERE org_id = ? AND key_hash = ? AND active = 1').get(this.org.id, hash(key));
  }
  // ---------------- people ----------------
  // Everyone who can sign in: from the settings file, plus names added by hand.
  team() {
    return this.db.prepare('SELECT id, name, step, job AS role, email FROM staff WHERE org_id = ? AND active = 1 AND step < ? ORDER BY step, rowid').all(this.org.id, BY_LINK)
      .map((s) => ({ id: s.id, name: s.name, step: this.stepName(s), stepNumber: s.step, role: s.role, email: s.email, added: byHand(s.id) || this.managed() }));
  }
  stepName(s) { return s.step === ON_ASK ? 'Only when a colleague asks' : this.org.steps[s.step]?.name || ''; }
  // Returns the id to sign in with. A name that exists already is that person.
  addPerson(name, step, { role = '', email = '' } = {}) {
    const clean = clip(name, 30);
    if (!clean) throw new Error('Type a name first.');
    const team = this.team();
    const same = team.find((s) => s.name.toLowerCase() === clean.toLowerCase());
    if (same) return same.id;
    if (step !== ON_ASK && !(Number.isInteger(step) && this.org.steps[step])) throw new Error('Choose a team.');
    if (email && !isEmail(email)) throw new Error('That email address does not look right.');
    if (team.length >= 100) throw new Error('The list is full. Remove someone first.');
    const id = `new-${crypto.randomUUID()}`;
    this.db.prepare('INSERT INTO staff (org_id, id, name, step, key_hash, job, email) VALUES (?, ?, ?, ?, ?, ?, ?)').run(this.org.id, id, clean, step, hash(newSecret()), clip(role, 40), email);
    this.log('staff.added', { staffId: id });
    return id;
  }
  // Role and email of anyone. Name and team of people from the settings file
  // stay as that file says, because it is read again at every start.
  editPerson(id, { name, step, role = '', email = '' }) {
    const s = this.staff(String(id));
    if (!s || s.step === BY_LINK) return;
    if (email && !isEmail(email)) throw new Error('That email address does not look right.');
    this.db.prepare('UPDATE staff SET job = ?, email = ? WHERE org_id = ? AND id = ?').run(clip(role, 40), email, this.org.id, s.id);
    if (byHand(s.id) || this.managed()) {
      const clean = clip(name, 30);
      if (!clean) throw new Error('Type a name first.');
      if (this.team().some((p) => p.id !== s.id && p.name.toLowerCase() === clean.toLowerCase())) throw new Error('Someone with that name is already in the list.');
      if (step !== ON_ASK && !(Number.isInteger(step) && this.org.steps[step])) throw new Error('Choose a team.');
      this.db.prepare('UPDATE staff SET name = ?, step = ? WHERE org_id = ? AND id = ?').run(clean, step, this.org.id, s.id);
    }
    this.route();
  }
  // Only people managed on the admin page. The others belong to the settings file.
  removePerson(id) {
    if (!(byHand(String(id)) || this.managed()) || !this.staff(id)) return;
    if (this.assignment(id)) throw new Error('This person is with a customer right now.');
    this.stopHelping(id);
    this.db.prepare("UPDATE staff SET active = 0, status = 'away', access = 'staff', password = NULL WHERE org_id = ? AND id = ?").run(this.org.id, id);
    this.db.prepare('DELETE FROM phones WHERE org_id = ? AND staff_id = ?').run(this.org.id, id);
    this.setPhoto(id, null);
    for (const r of this.line(id)) this.unhold(r.id, id);
    this.log('staff.removed', { staffId: id });
    this.route();
  }

  // ---------------- phones ----------------
  // Connecting a phone gives it its own key, so it can be removed on its own.
  addPhone(staffId, now = Date.now()) {
    const key = newSecret();
    this.db.prepare('INSERT INTO phones (key_hash, org_id, staff_id, created_at) VALUES (?, ?, ?, ?)').run(hash(key), this.org.id, staffId, now);
    return key;
  }
  setPush(keyHash, subscription) {
    this.db.prepare('UPDATE phones SET push = ? WHERE org_id = ? AND key_hash = ?').run(subscription && JSON.stringify(subscription), this.org.id, keyHash);
    this.route();
  }
  removePhone(keyHash) {
    this.db.prepare('DELETE FROM phones WHERE org_id = ? AND key_hash = ?').run(this.org.id, keyHash);
    this.route();
  }
  phone(keyHash) {
    return this.db.prepare('SELECT * FROM phones WHERE org_id = ? AND key_hash = ?').get(this.org.id, keyHash);
  }
  // Phones that can ring for this person.
  ringable(staffId) {
    return this.db.prepare('SELECT * FROM phones WHERE org_id = ? AND staff_id = ? AND push IS NOT NULL').all(this.org.id, staffId);
  }

  openRequests() {
    return this.db.prepare("SELECT * FROM requests WHERE org_id = ? AND state IN ('routing','held','accepted','active') ORDER BY created_at").all(this.org.id);
  }
  // The request this person is handling now, if any.
  assignment(staffId) {
    return this.db.prepare("SELECT * FROM requests WHERE org_id = ? AND assigned_to = ? AND state IN ('accepted','active')").get(this.org.id, staffId);
  }

  // Everyone allowed to take this request at its current step, busy or not.
  // Being online, or having a phone we can ring, is not enough: they must also be set to available, cover the
  // category, not have declined, and have agreed if their step asks for that.
  reachable(req) {
    const declined = this.declinedBy(req.id);
    return this.db.prepare("SELECT * FROM staff WHERE org_id = ? AND active = 1 AND status = 'available' AND step <= ? ORDER BY step").all(this.org.id, req.step).filter((s) => {
      if (this.org.steps[s.step]?.mustAgree && !s.opted_in) return false;
      const cats = JSON.parse(s.categories);
      if (req.category && cats.length && !cats.includes(req.category)) return false;
      return !declined.has(s.id) && (this.isOnline(s.id) || this.ringable(s.id).length > 0);
    });
  }
  declinedBy(id) {
    return new Set(this.db.prepare('SELECT staff_id FROM offers WHERE request_id = ? AND declined = 1').all(id).map((r) => r.staff_id));
  }
  eligible(req) {
    return this.reachable(req).filter((s) => !this.busy(s.id));
  }
  // In a call, or about to be brought into one.
  busy(staffId) { return !!this.assignment(staffId) || !!this.helping(staffId); }
  // What a visitor may know BEFORE asking for help. It comes from who is really
  // connected and free, and gives no names or head counts.
  availability() {
    const anyone = this.reachable({ id: '', step: this.last, category: null });
    const free = anyone.filter((s) => !this.busy(s.id));
    // A phone that can ring is not the same as a person who is here, so say so.
    const here = free.filter((s) => this.isOnline(s.id));
    if (here.some((s) => s.step === 0)) return 'now';
    if (here.length) return 'backup';
    if (free.length) return 'phone';
    return anyone.length ? 'busy' : 'none';
  }
  // The face on the company's website: someone who is here right now, is free and
  // chose to be shown. Only the first name leaves the building.
  face() {
    const photo = this.db.prepare('SELECT id FROM photos WHERE org_id = ? AND staff_id = ?');
    for (const s of this.reachable({ id: '', step: this.last, category: null }).sort((a, b) => a.step - b.step)) {
      if (this.busy(s.id) || !this.isOnline(s.id)) continue;
      const found = photo.get(this.org.id, s.id);
      if (found) return { name: s.name.split(/\s+/)[0], photo: `/photo/${found.id}` };
    }
    return null;
  }
  // Small JPEG only, made by our own page. null takes it off the website at once.
  setPhoto(staffId, base64) {
    this.db.prepare('DELETE FROM photos WHERE org_id = ? AND staff_id = ?').run(this.org.id, staffId);
    if (base64 === null) return true;
    const jpeg = typeof base64 === 'string' && base64.length < 50_000 ? Buffer.from(base64, 'base64') : null;
    if (!jpeg || jpeg.length < 100 || jpeg.readUIntBE(0, 3) !== 0xffd8ff) return false;
    // A new random address each time, so an old photo cannot be opened any more.
    this.db.prepare('INSERT INTO photos (org_id, staff_id, id, jpeg) VALUES (?, ?, ?, ?)').run(this.org.id, staffId, crypto.randomUUID(), jpeg);
    return true;
  }
  myPhoto(staffId) {
    const p = this.db.prepare('SELECT id FROM photos WHERE org_id = ? AND staff_id = ?').get(this.org.id, staffId);
    return p ? `/photo/${p.id}` : null;
  }
  photo(id) { return this.db.prepare('SELECT jpeg FROM photos WHERE id = ?').get(id)?.jpeg; }

  // What happened at each step so far. "missed" says why the request moved on,
  // so a manager can tell "nobody answered" from "everyone was busy".
  trail(req) {
    const start = this.db.prepare("SELECT MAX(n) n FROM events WHERE request_id = ? AND type IN ('request.created','request.retried','request.released','request.unheld')").get(req.id).n;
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
  // Who else was asked and is still thinking about it, once someone took it.
  othersAsked(id, staffId) {
    return this.db.prepare('SELECT staff_id FROM offers WHERE request_id = ? AND declined = 0 AND staff_id != ?').all(id, staffId).map((r) => r.staff_id);
  }
  // Requests to show on one person's dashboard.
  offersFor(staffId) {
    return this.openRequests().filter((r) => r.state === 'routing' && this.eligible(r).some((s) => s.id === staffId));
  }

  // ---------------- customer actions ----------------
  create({ name, category, description, bookingRef, agreed, language } = {}, now = Date.now(), { ip = null, device = null, again = null } = {}) {
    if (!Object.hasOwn(this.org.categories, category)) throw new Error('Please choose what you need help with.');
    const id = crypto.randomUUID();
    const token = newSecret(); // proves "I am the person who made this request"
    this.db.prepare(`INSERT INTO requests
      (id, org_id, token_hash, customer_name, category, description, booking_ref, state, step, step_deadline, created_at, agreed_terms, ip, device, language)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'routing', 0, ?, ?, ?, ?, ?, ?)`)
      .run(id, this.org.id, hash(token), clip(name, 40) || 'Customer', category, clip(description, 500), clip(bookingRef, 40),
        this.deadline(0, now), now, agreed ? clip(agreed, 20) : null, ip, device && hash(device), cleanLanguage(language) || 'en');
    this.log('request.created', { requestId: id, detail: category, now });
    // Back through the link of an earlier promise: first to the person they know.
    if (again) {
      this.db.prepare('UPDATE requests SET again_of = ? WHERE id = ?').run(again.id, id);
      const who = again.staff_id && this.staff(again.staff_id);
      if (who?.status === 'available' && (this.isOnline(who.id) || this.ringable(who.id).length)) {
        this.db.prepare("UPDATE requests SET state = 'held', held_by = ?, held_at = ?, step_deadline = NULL, direct = 1 WHERE id = ?").run(who.id, now, id);
        this.log('request.held', { requestId: id, staffId: who.id, now });
      }
    }
    this.route(now);
    return { id, token };
  }

  retry(id, now = Date.now()) {
    const { ip, device } = this.request(id) || {};
    if (this.isBlocked({ ip, deviceHash: device }, now)) return false;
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
    // Someone in a line belongs to the person who held them, and to nobody else.
    if (!req || this.helping(staffId) || !(req.state === 'held' ? req.held_by === staffId : req.state === 'routing' && this.eligible(req).some((s) => s.id === staffId))) return false;
    let won = false;
    try {
      won = this.db.prepare("UPDATE requests SET state = 'accepted', assigned_to = ?, accepted_at = ?, step_deadline = NULL WHERE id = ? AND org_id = ? AND assigned_to IS NULL AND (state = 'routing' OR (state = 'held' AND held_by = ?))")
        .run(staffId, now, id, this.org.id, staffId).changes === 1;
    } catch (err) {
      if (!/UNIQUE/.test(err.message)) throw err; // unique index: this person already has an open request
    }
    if (won) {
      this.log('request.accepted', { requestId: id, staffId, detail: this.org.steps[req.step].name, now });
      if (req.again_of) this.db.prepare("UPDATE followups SET state = 'done' WHERE id = ?").run(req.again_of); // they are talking: promise kept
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

  setLanguage(id, code) {
    if (cleanLanguage(code)) this.db.prepare('UPDATE requests SET language = ? WHERE id = ? AND org_id = ?').run(code, id, this.org.id);
  }

  // ---------------- blocking ----------------
  isBlocked({ ip = null, device = null, deviceHash = device && hash(device) }, now = Date.now()) {
    return !!this.db.prepare('SELECT 1 FROM blocks WHERE org_id = ? AND expires_at > ? AND (device = ? OR (network = 1 AND ip = ?))').get(this.org.id, now, deviceHash, ip);
  }
  // Only the customer this person is talking to. Ends the session too.
  block(staffId, { network = false } = {}, now = Date.now()) {
    const req = this.assignment(staffId);
    if (!req) return false;
    const add = (byNetwork, ms) => this.db.prepare('INSERT INTO blocks (id, org_id, request_id, staff_id, device, ip, network, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), this.org.id, req.id, staffId, byNetwork ? null : req.device, req.ip, byNetwork ? 1 : 0, now, now + ms);
    add(false, 30 * DAY);
    if (network) add(true, DAY / 24);
    this.log('customer.blocked', { requestId: req.id, staffId, detail: network ? 'device and network' : 'device', now });
    this.finish(req.id, { by: 'staff blocked them', resolved: false, now });
    // Anything else the same device had waiting stops ringing as well.
    if (req.device) for (const r of this.openRequests()) if (r.device === req.device && ['routing', 'held'].includes(r.state)) this.finish(r.id, { by: 'blocked', now });
    return true;
  }
  blocks(now = Date.now()) {
    return this.db.prepare('SELECT b.*, r.category FROM blocks b JOIN requests r ON r.id = b.request_id WHERE b.org_id = ? AND b.expires_at > ? ORDER BY b.created_at DESC').all(this.org.id, now)
      .map((b) => ({ id: b.id, topic: this.org.categories[b.category] || b.category, by: this.staff(b.staff_id)?.name || 'Removed', ip: b.ip, network: !!b.network, at: b.created_at, until: b.expires_at }));
  }
  unblock(id) {
    if (this.db.prepare('DELETE FROM blocks WHERE id = ? AND org_id = ?').run(String(id), this.org.id).changes) this.log('customer.unblocked', { detail: String(id) });
  }
  // Saves one message, if this customer agreed to terms that say so. Returns its number.
  keep(req, { by, name, text, spoken = false }, now = Date.now()) {
    if (!(req.agreed_terms >= SAVES_FROM)) return null;
    return Number(this.db.prepare('INSERT INTO messages (org_id, request_id, at, by_staff, name, text, spoken) VALUES (?, ?, ?, ?, ?, ?, ?)').run(this.org.id, req.id, now, by, name, text, Number(spoken)).lastInsertRowid);
  }
  keepTranslation(row, text) {
    if (row) this.db.prepare('UPDATE messages SET translation = ? WHERE id = ?').run(text, row);
  }
  // The terms promise 90 days for addresses and 12 months for conversations, so
  // keep that promise without anyone remembering.
  forgetOld(now = Date.now()) {
    const year = now - 365 * DAY;
    this.db.prepare('DELETE FROM messages WHERE at < ?').run(year);
    this.db.prepare('DELETE FROM audit WHERE at < ?').run(year);
    this.db.prepare("UPDATE audit SET ip = '' WHERE at < ?").run(now - 90 * DAY);
    this.db.prepare("DELETE FROM ai_notes WHERE at < ? OR about IN (SELECT id FROM requests WHERE created_at < ?)").run(year, year);
    this.db.prepare("UPDATE requests SET customer_name = 'Customer', description = '', booking_ref = '' WHERE created_at < ? AND ended_at IS NOT NULL").run(year);
    this.db.prepare('UPDATE requests SET ip = NULL, device = NULL WHERE created_at < ? AND (ip IS NOT NULL OR device IS NOT NULL)').run(now - 90 * DAY);
    this.db.prepare('DELETE FROM blocks WHERE expires_at < ?').run(now);
  }

  // ---------------- a personal line ----------------
  // "Hold for me": the ringing stops, and this customer waits for one person.
  // Allowed during a call too, which is when people need it most.
  line(staffId) {
    return this.db.prepare("SELECT * FROM requests WHERE org_id = ? AND held_by = ? AND state = 'held' ORDER BY held_at, created_at").all(this.org.id, staffId);
  }
  // What a person who is in a call may hold for later.
  waitingFor(staffId) {
    return this.openRequests().filter((r) => r.state === 'routing' && this.reachable(r).some((s) => s.id === staffId));
  }
  hold(id, staffId, now = Date.now()) {
    if (!this.waitingFor(staffId).some((r) => r.id === id) || this.line(staffId).length >= 20) return false;
    const won = this.db.prepare("UPDATE requests SET state = 'held', held_by = ?, held_at = ?, step_deadline = NULL WHERE id = ? AND org_id = ? AND state = 'routing'")
      .run(staffId, now, id, this.org.id).changes === 1;
    if (won) {
      this.log('request.held', { requestId: id, staffId, now });
      this.route(now);
    }
    return won;
  }
  // Back to everyone, with a full new wait.
  unhold(id, staffId, now = Date.now()) {
    const ok = this.db.prepare("UPDATE requests SET state = 'routing', held_by = NULL, held_at = NULL, direct = 0, step = 0, step_deadline = ? WHERE id = ? AND org_id = ? AND state = 'held' AND held_by = ?")
      .run(this.deadline(0, now), id, this.org.id, staffId).changes === 1;
    if (ok) {
      this.db.prepare('DELETE FROM offers WHERE request_id = ? AND declined = 0').run(id);
      this.log('request.unheld', { requestId: id, staffId, now });
      this.route(now);
    }
    return ok;
  }

  setStatus(staffId, status) {
    if (!['available', 'away'].includes(status)) return;
    this.db.prepare('UPDATE staff SET status = ? WHERE org_id = ? AND id = ?').run(status, this.org.id, staffId);
    this.log('staff.status', { staffId, detail: status });
    if (status === 'away') {
      this.stopHelping(staffId);
      for (const r of this.line(staffId)) this.unhold(r.id, staffId);
    }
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
  finish(id, { by, resolved = null, needsTime = false, now = Date.now() }) {
    const req = this.request(id);
    if (!req) return false;
    const inSession = ['accepted', 'active'].includes(req.state);
    if (!inSession && !['routing', 'held', 'unavailable'].includes(req.state)) return false; // already over
    const state = inSession ? 'completed' : req.state === 'unavailable' ? 'unavailable' : 'cancelled';
    this.db.prepare('UPDATE requests SET state = ?, resolved = ?, needs_time = ?, step_deadline = NULL, ended_at = ? WHERE id = ? AND org_id = ?')
      .run(state, resolved === null ? null : Number(resolved), Number(needsTime), now, id, this.org.id);
    this.closeEscalation(id);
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
      this.closeEscalation(id);
      this.db.prepare('DELETE FROM offers WHERE request_id = ? AND declined = 0').run(id); // it rings again, so record who is asked again
      this.log('request.released', { requestId: id, staffId: req.assigned_to, detail: 'staff disconnected', now });
      this.route(now);
    }
  }

  // ---------------- escalation ----------------
  // While the call goes on, the staff member picks people from the list. Whoever
  // is here, or has a phone we can ring, is rung like for a customer. The others
  // get a private link by email. The first to join is held in a waiting room, and
  // only when the staff member says so does the customer move over to them.
  //
  //   open -> ready -> done        (closed: call ended or cancelled, expired: no answer)
  escalation(requestId) {
    return this.db.prepare("SELECT * FROM escalations WHERE org_id = ? AND request_id = ? AND state IN ('open','ready')").get(this.org.id, requestId);
  }
  openEscalations() {
    return this.db.prepare("SELECT * FROM escalations WHERE org_id = ? AND state IN ('open','ready')").all(this.org.id);
  }
  invites(escalationId) {
    return this.db.prepare('SELECT * FROM invites WHERE escalation_id = ? ORDER BY rowid').all(escalationId);
  }
  // The invite together with its escalation, or undefined.
  invite(tokenHash) {
    return this.db.prepare('SELECT * FROM invites i JOIN escalations e ON e.id = i.escalation_id WHERE i.token_hash = ? AND e.org_id = ?').get(tokenHash, this.org.id);
  }

  // Everyone this person can ask, and whether they would ring right now. Those who
  // can answer come first, and among them it is a queue: whoever was picked last
  // goes to the back, so the same engineer is not asked every time.
  colleagues(staffId) {
    const asked = new Map(this.db.prepare('SELECT i.staff_id id, MAX(e.created_at) at FROM invites i JOIN escalations e ON e.id = i.escalation_id WHERE e.org_id = ? AND i.staff_id IS NOT NULL GROUP BY i.staff_id').all(this.org.id).map((r) => [r.id, r.at]));
    return this.team().filter((s) => s.id !== staffId).map((s) => ({ ...s, now: this.canHelp(s.id) ? 'rings' : this.busy(s.id) ? 'busy' : 'away' }))
      .sort((a, b) => (b.now === 'rings') - (a.now === 'rings') || (asked.get(a.id) || 0) - (asked.get(b.id) || 0));
  }
  // The same rules as for customers: switched on, agreed if needed, and free.
  canHelp(staffId) {
    const s = this.staff(staffId);
    return !!s && s.status === 'available' && !(this.org.steps[s.step]?.mustAgree && !s.opted_in) && !this.busy(staffId) && (this.isOnline(staffId) || this.ringable(staffId).length > 0);
  }
  // Open questions that ring for this person.
  asksFor(staffId) {
    if (!this.canHelp(staffId)) return [];
    return this.db.prepare("SELECT e.*, i.token_hash FROM invites i JOIN escalations e ON e.id = i.escalation_id WHERE e.org_id = ? AND e.state = 'open' AND i.staff_id = ? AND i.delivery != 'declined' ORDER BY e.created_at").all(this.org.id, staffId);
  }
  // The call this person is waiting to be brought into.
  helping(staffId) {
    return this.db.prepare("SELECT * FROM escalations WHERE org_id = ? AND state = 'ready' AND taken_by = ?").get(this.org.id, staffId);
  }
  stopHelping(staffId) {
    const esc = this.helping(staffId);
    if (esc) this.untake(esc.id);
  }
  takeAsk(escalationId, staffId, now = Date.now()) {
    const ask = this.asksFor(staffId).find((e) => e.id === escalationId);
    return !!ask && this.take(ask.token_hash, '', now, staffId);
  }
  declineAsk(escalationId, staffId) {
    const ask = this.asksFor(staffId).find((e) => e.id === escalationId);
    if (ask) this.delivered(ask.token_hash, 'declined');
  }

  // `to` = ids of people in the list. Returns the new links, which are only
  // known now, or null if this person has no call or already asked.
  escalate(staffId, { note, to, slack = false }, now = Date.now()) {
    const req = this.assignment(staffId);
    const text = maskCards(String(note ?? '').trim()).slice(0, 500);
    const people = this.colleagues(staffId).filter((p) => Array.isArray(to) && to.includes(p.id));
    if (!req || !text || (!people.length && !slack) || this.escalation(req.id)) return null;
    const id = crypto.randomUUID();
    const expires = now + (this.org.escalation?.seconds || 300) * 1000;
    this.db.prepare("INSERT INTO escalations (id, org_id, request_id, asked_by, note, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)")
      .run(id, this.org.id, req.id, staffId, text, now, expires);
    const targets = people.map((p) => ({ staffId: p.id, name: p.name, label: p.role || p.step, channel: p.now === 'rings' ? 'ring' : p.email ? 'email' : 'link', email: p.email }));
    if (slack) targets.push({ name: '', label: 'Slack', channel: 'slack' });
    const links = targets.map((t) => {
      const token = newSecret();
      this.db.prepare('INSERT INTO invites (token_hash, escalation_id, name, label, channel, delivery, staff_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(hash(token), id, t.name, t.label, t.channel, { link: 'copy', ring: 'ringing' }[t.channel] || 'sending', t.staffId || null);
      return { ...t, token, tokenHash: hash(token) };
    });
    this.log('escalation.asked', { requestId: req.id, staffId, detail: String(links.length), now });
    return { req, note: text, links };
  }
  delivered(tokenHash, delivery) {
    this.db.prepare('UPDATE invites SET delivery = ? WHERE token_hash = ?').run(delivery, tokenHash);
    this.onChange();
  }

  // Someone pressed Join. As with accept(), only one UPDATE can match.
  // staffId is set when a person in the system joins from their own dashboard.
  take(tokenHash, typedName, now = Date.now(), staffId = null) {
    const inv = this.invite(tokenHash);
    const name = inv && (inv.name || clip(typedName, 30));
    if (!name) return false;
    const won = this.db.prepare("UPDATE escalations SET state = 'ready', taken_invite = ?, taken_by = ? WHERE id = ? AND state = 'open' AND expires_at > ?").run(tokenHash, staffId || helperId(inv.id), inv.id, now).changes === 1;
    if (won) {
      // Whoever used a link becomes a staff member for this one call only.
      if (!staffId) this.db.prepare("INSERT INTO staff (org_id, id, name, step, key_hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT (org_id, id) DO UPDATE SET name = excluded.name, active = 1")
        .run(this.org.id, helperId(inv.id), name, BY_LINK, hash(newSecret()));
      this.log('escalation.accepted', { requestId: inv.request_id, staffId: staffId || helperId(inv.id), now });
    }
    this.onChange();
    return won;
  }
  // They left the waiting room before being brought in, so others may join again.
  untake(escalationId, now = Date.now()) {
    if (this.db.prepare("UPDATE escalations SET state = 'open', taken_invite = NULL, taken_by = NULL, expires_at = MAX(expires_at, ?) WHERE id = ? AND state = 'ready'").run(now + 60_000, escalationId).changes) this.onChange();
  }

  // The customer moves from this staff member to the one in the waiting room.
  handOver(staffId, now = Date.now()) {
    const req = this.assignment(staffId);
    const esc = req && this.escalation(req.id);
    if (esc?.state !== 'ready') return null;
    const to = esc.taken_by;
    if (this.assignment(to)) return null; // they took another call in the meantime
    const ok = this.db.prepare("UPDATE requests SET assigned_to = ? WHERE id = ? AND org_id = ? AND assigned_to = ? AND state IN ('accepted','active')").run(to, req.id, this.org.id, staffId).changes === 1;
    if (!ok) return null;
    this.db.prepare("UPDATE escalations SET state = 'done' WHERE id = ?").run(esc.id);
    this.log('escalation.handed_over', { requestId: req.id, staffId: to, now });
    this.route(now);
    return { id: to, name: this.staff(to).name };
  }
  // The private note that came with a call, for the person who took it over.
  handoverNote(staffId) {
    const esc = this.db.prepare("SELECT e.* FROM escalations e JOIN requests r ON r.id = e.request_id WHERE e.org_id = ? AND e.taken_by = ? AND e.state = 'done' AND r.assigned_to = e.taken_by AND r.state IN ('accepted','active') ORDER BY e.created_at DESC").get(this.org.id, staffId);
    return esc ? { from: this.staff(esc.asked_by)?.name || 'A colleague', note: esc.note } : null;
  }
  closeEscalation(requestId, state = 'closed') {
    return this.db.prepare("UPDATE escalations SET state = ? WHERE org_id = ? AND request_id = ? AND state IN ('open','ready')").run(state, this.org.id, requestId).changes === 1;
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
        this.db.prepare('UPDATE requests SET step = ?, step_deadline = ? WHERE id = ? AND step = ?').run(req.step + 1, this.deadline(req.step + 1, now, this.waitingSince(req.id) ?? now), req.id, req.step);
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
    return here.every((s) => this.busy(s.id)) ? 'busy' : 'no_answer';
  }

  log(type, { requestId = null, staffId = null, detail = null, now = Date.now() } = {}) {
    this.db.prepare('INSERT INTO events (org_id, request_id, staff_id, type, detail, at) VALUES (?, ?, ?, ?, ?, ?)').run(this.org.id, requestId, staffId, type, detail, now);
  }
}
