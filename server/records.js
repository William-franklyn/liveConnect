// records.js
// The company's memory: who changed what (the audit log), what happened with
// customers (the event history), downloads for a spreadsheet, and backups.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DAY = 24 * 60 * 60_000;
export const KEEP_BACKUPS = 14;

// The code only ever adds rows here. Nobody can edit the log from the app.
export function audit(db, org, actor, action, { about = '', detail = '', ip = '', now = Date.now() } = {}) {
  db.prepare('INSERT INTO audit (org_id, at, by_id, by_name, action, about, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(org.id, now, actor?.id ?? null, actor?.name ?? '', action, String(about).slice(0, 200), String(detail).slice(0, 300), ip);
}

// Which events of a request are worth a line in the log.
const CALLS = ['request.created', 'request.accepted', 'session.ended', 'request.cancelled', 'request.unavailable', 'customer.blocked', 'escalation.asked', 'escalation.handed_over', 'later.asked', 'later.sent', 'later.fixed'];

// kind: 'all' | 'team' | 'calls'. Newest first, `before` is where the last page ended.
export function readLog(db, org, { kind = 'all', person = '', before = Number.MAX_SAFE_INTEGER, limit = 60 } = {}) {
  const until = Number(before) || Number.MAX_SAFE_INTEGER;
  const names = new Map(db.prepare('SELECT id, name FROM staff WHERE org_id = ?').all(org.id).map((s) => [s.id, s.name]));
  const topic = (id) => { const r = db.prepare('SELECT category FROM requests WHERE id = ?').get(id); return r ? org.categories[r.category] || r.category : ''; };
  const team = kind === 'calls' ? [] : db.prepare('SELECT * FROM audit WHERE org_id = ? AND at < ? AND (? = \'\' OR by_id = ?) ORDER BY at DESC, n DESC LIMIT ?').all(org.id, until, person, person, limit)
    .map((a) => ({ at: a.at, by: a.by_name, action: a.action, about: a.action.startsWith('conversation.') ? topic(a.about) : a.about, detail: a.detail, ip: a.ip || '' }));
  const calls = kind === 'team' ? [] : db.prepare(`SELECT e.*, r.category FROM events e LEFT JOIN requests r ON r.id = e.request_id WHERE e.org_id = ? AND e.at < ? AND (? = '' OR e.staff_id = ?) AND e.type IN (${CALLS.map(() => '?').join(',')}) ORDER BY e.at DESC, e.n DESC LIMIT ?`).all(org.id, until, person, person, ...CALLS, limit)
    .map((e) => ({ at: e.at, by: e.staff_id ? names.get(e.staff_id) || 'Removed' : '', action: e.type, about: org.categories[e.category] || e.category || '', detail: '', ip: '' }));
  const all = [...team, ...calls].sort((a, b) => b.at - a.at).slice(0, limit);
  if (all.length < limit) return { lines: all, next: null };
  // Two lines can share one millisecond. Move that whole moment to the next page, so none gets lost.
  const edge = all.at(-1).at;
  const whole = all.filter((x) => x.at > edge);
  return whole.length ? { lines: whole, next: edge + 1 } : { lines: all, next: edge };
}

// ---------------- downloads ----------------
// A cell that starts with = + - @ runs as a formula in Excel. A customer could
// type one on purpose, so such a cell gets a harmless quote in front.
const cell = (v) => {
  const s = String(v ?? '');
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
};
const csv = (head, rows) => `\ufeff${[head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`; // the first character tells Excel it is UTF-8
const when = (at) => (at ? new Date(at).toISOString() : '');

export const EXPORTS = {
  requests(db, org) {
    const names = new Map(db.prepare('SELECT id, name FROM staff WHERE org_id = ?').all(org.id).map((s) => [s.id, s.name]));
    const rows = db.prepare('SELECT * FROM requests WHERE org_id = ? ORDER BY created_at').all(org.id);
    return csv(['Id', 'Started (UTC)', 'Answered (UTC)', 'Ended (UTC)', 'Topic', 'Customer', 'Description', 'Reference', 'Language', 'Result', 'Solved', 'Needs more time', 'Staff'],
      rows.map((r) => [r.id, when(r.created_at), when(r.accepted_at), when(r.ended_at), org.categories[r.category] || r.category, r.customer_name, r.description, r.booking_ref, r.language, r.state, r.resolved === null ? '' : r.resolved ? 'yes' : 'no', r.needs_time ? 'yes' : '', names.get(r.assigned_to) || '']));
  },
  conversations(db, org) {
    return csv(['Request id', 'Time (UTC)', 'From', 'Name', 'Text', 'Translation', 'Spoken'],
      db.prepare('SELECT * FROM messages WHERE org_id = ? ORDER BY id').all(org.id).map((m) => [m.request_id, when(m.at), m.by_staff ? 'staff' : 'customer', m.name, m.text, m.translation, m.spoken ? 'yes' : '']));
  },
  followups(db, org) {
    const names = new Map(db.prepare('SELECT id, name FROM staff WHERE org_id = ?').all(org.id).map((s) => [s.id, s.name]));
    return csv(['Request id', 'Asked (UTC)', 'Kind', 'Email', 'Call planned (UTC)', 'State', 'Staff', 'Note', 'Sent (UTC)'],
      db.prepare('SELECT * FROM followups WHERE org_id = ? ORDER BY created_at').all(org.id).map((f) => [f.request_id, when(f.created_at), f.kind, f.email, when(f.call_at), f.state, names.get(f.staff_id) || '', f.note, when(f.sent_at)]));
  },
  log(db, org) {
    return csv(['Time (UTC)', 'Who', 'Action', 'About', 'Detail', 'Address'], db.prepare('SELECT * FROM audit WHERE org_id = ? ORDER BY n').all(org.id).map((a) => [when(a.at), a.by_name, a.action, a.about, a.detail, a.ip]));
  },
};

// ---------------- backups ----------------
// VACUUM INTO makes a complete, consistent copy while everything keeps running.
// Copying the file by hand could miss what is still in the -wal file next to it.
export class Backups {
  constructor(db, dbFile) {
    this.db = db;
    this.dir = dbFile === ':memory:' ? null : path.join(path.dirname(dbFile), 'backups');
  }
  list() {
    if (!this.dir || !fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter((f) => /^liveconnect-[\dT-]+\.db$/.test(f)).sort().reverse()
      .map((name) => ({ name, at: fs.statSync(path.join(this.dir, name)).mtimeMs, size: fs.statSync(path.join(this.dir, name)).size }));
  }
  make(now = Date.now()) {
    if (!this.dir) return null;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const name = `liveconnect-${new Date(now).toISOString().slice(0, 19).replaceAll(':', '-')}.db`;
    const file = path.join(this.dir, name);
    if (fs.existsSync(file)) return name;
    this.db.prepare('VACUUM INTO ?').run(`${file}.part`);
    fs.chmodSync(`${file}.part`, 0o600);
    fs.renameSync(`${file}.part`, file); // a half-written backup never looks like a real one
    for (const old of this.list().slice(KEEP_BACKUPS)) fs.rmSync(path.join(this.dir, old.name));
    return name;
  }
  daily(now = Date.now()) {
    const [last] = this.list();
    if (this.dir && (!last || now - last.at > DAY - 60_000)) this.make(now);
  }
  file(name) {
    return this.list().some((b) => b.name === name) ? path.join(this.dir, name) : null;
  }
}

// Is this file a healthy liveConnect database? Throws with a reason if not.
export function checkBackup(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('The file is damaged.');
    return { people: db.prepare('SELECT COUNT(*) n FROM staff WHERE active = 1').get().n, requests: db.prepare('SELECT COUNT(*) n FROM requests').get().n };
  } finally { db.close(); }
}
