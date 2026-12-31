// later.js
// "Keep me posted" and "Schedule a call": what happens after a call that did
// not finish the job. The customer leaves an email if they want to. A staff
// member sees the promise on their dashboard until it is kept.
//
//   open -> sent (news went out) -> fixed (the customer said it works)
//        -> done (they talked again, or staff closed it)

import crypto from 'node:crypto';
import { BY_LINK, isEmail, newSecret } from './db.js';
import { maskCards } from './safety.js';

const DAY = 24 * 60 * 60_000;
const OVER = ['completed', 'cancelled', 'unavailable'];

export class Later {
  constructor(desk) {
    this.desk = desk;
    this.db = desk.db;
    this.org = desk.org.id;
  }

  // The customer asks. Asking again changes the first answer.
  add(requestToken, { kind, email, callAt, zone } = {}, now = Date.now()) {
    const req = this.desk.requestByToken(String(requestToken));
    if (!req || !OVER.includes(req.state) || now - req.created_at > DAY) throw new Error('This request is no longer open.');
    if (!['posted', 'call'].includes(kind)) throw new Error('Choose how we should contact you.');
    const to = String(email ?? '').trim();
    if (!isEmail(to)) throw new Error('Please check your email address.');
    const at = kind === 'call' ? Number(callAt) : null;
    if (kind === 'call' && !(at >= now + 5 * 60_000 && at <= now + 60 * DAY)) throw new Error('Choose a time in the next 60 days.');
    const before = this.db.prepare('SELECT * FROM followups WHERE org_id = ? AND request_id = ?').get(this.org, req.id);
    if (before && before.state !== 'open') throw new Error('We already have your request.');
    const owner = req.assigned_to && this.desk.staff(req.assigned_to);
    this.db.prepare(`INSERT INTO followups (id, org_id, request_id, token, staff_id, kind, email, call_at, zone, state, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', '', ?)
      ON CONFLICT (org_id, request_id) DO UPDATE SET kind = excluded.kind, email = excluded.email, call_at = excluded.call_at, zone = excluded.zone, reminded = 0`)
      .run(crypto.randomUUID(), this.org, req.id, newSecret(), owner && owner.step !== BY_LINK ? owner.id : null, kind, to, at, timeZone(zone), now);
    this.desk.log('later.asked', { requestId: req.id, detail: kind, now });
    this.desk.onChange();
    return this.db.prepare('SELECT * FROM followups WHERE org_id = ? AND request_id = ?').get(this.org, req.id);
  }

  get(id) {
    return this.db.prepare('SELECT * FROM followups WHERE org_id = ? AND id = ?').get(this.org, String(id));
  }
  byToken(token) {
    return this.db.prepare('SELECT * FROM followups WHERE org_id = ? AND token = ?').get(this.org, String(token));
  }
  // The person who made the promise, or null when they are gone: then anyone may keep it.
  owner(f) {
    return (f.staff_id && this.desk.staff(f.staff_id)) || null;
  }
  mayAct(f, staffId) {
    const me = this.desk.staff(staffId);
    return !!me && me.step !== BY_LINK && (this.owner(f)?.id ?? staffId) === staffId;
  }
  listFor(staffId) {
    return this.db.prepare("SELECT * FROM followups WHERE org_id = ? AND state = 'open' ORDER BY COALESCE(call_at, created_at)").all(this.org).filter((f) => this.mayAct(f, staffId));
  }

  // Staff wrote the update, or invite the customer into the call.
  sent(id, staffId, note, now = Date.now()) {
    const f = this.get(id);
    const text = maskCards(String(note ?? '').trim()).slice(0, 500);
    if (!f || f.state !== 'open' || !this.mayAct(f, staffId)) return null;
    if (!text) return null;
    // A call stays on the list until it really happens.
    this.db.prepare('UPDATE followups SET note = ?, sent_at = ?, staff_id = ?, state = ? WHERE id = ?').run(text, now, staffId, f.kind === 'call' ? 'open' : 'sent', f.id);
    this.desk.log('later.sent', { requestId: f.request_id, staffId, detail: f.kind, now });
    this.desk.onChange();
    return this.get(id);
  }
  // The email did not go out, so the promise is not kept yet.
  unsent(id) {
    this.db.prepare("UPDATE followups SET sent_at = NULL, state = 'open' WHERE id = ? AND state IN ('open','sent')").run(id);
    this.desk.onChange();
  }
  close(id, staffId = null, now = Date.now()) {
    const f = this.get(id);
    if (!f || (staffId && !this.mayAct(f, staffId))) return;
    this.db.prepare("UPDATE followups SET state = 'done' WHERE id = ?").run(f.id);
    this.desk.log('later.done', { requestId: f.request_id, staffId, now });
    this.desk.onChange();
  }
  // "It works, thank you." The best proof there is that a problem was solved.
  fixed(token, now = Date.now()) {
    const f = this.byToken(token);
    if (!f || f.state !== 'sent') return null;
    this.db.prepare("UPDATE followups SET state = 'fixed' WHERE id = ?").run(f.id);
    this.db.prepare('UPDATE requests SET resolved = 1 WHERE id = ?').run(f.request_id);
    this.desk.log('later.fixed', { requestId: f.request_id, staffId: f.staff_id, now });
    this.desk.onChange();
    return f;
  }

  // Calls that start in five minutes and whose people were not told yet.
  due(now = Date.now()) {
    const list = this.db.prepare("SELECT * FROM followups WHERE org_id = ? AND kind = 'call' AND state = 'open' AND reminded = 0 AND call_at <= ?").all(this.org, now + 5 * 60_000);
    for (const f of list) this.db.prepare('UPDATE followups SET reminded = 1 WHERE id = ?').run(f.id);
    return list;
  }
  // The page promises this: 30 days after we are done, the email is gone.
  forget(now = Date.now()) {
    this.db.prepare("DELETE FROM followups WHERE MAX(created_at, COALESCE(call_at, 0), COALESCE(sent_at, 0)) < ? - CASE state WHEN 'open' THEN ? ELSE ? END").run(now, 90 * DAY, 30 * DAY);
  }
}

function timeZone(zone) {
  try { return new Intl.DateTimeFormat('en', { timeZone: String(zone) }).resolvedOptions().timeZone; } catch { return 'UTC'; }
}
