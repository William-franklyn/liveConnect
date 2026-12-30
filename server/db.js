// db.js
// Storage: one SQLite file, using the SQLite built into Node (no extra install).
// Every row belongs to an organization (org_id), so adding a second company
// later does not mean redesigning the tables.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS staff (
  org_id     TEXT NOT NULL,
  id         TEXT NOT NULL,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL CHECK (role IN ('primary','backup')),
  categories TEXT NOT NULL DEFAULT '[]',      -- [] means "all categories"
  key_hash   TEXT NOT NULL UNIQUE,            -- we never store the key itself
  status     TEXT NOT NULL DEFAULT 'away' CHECK (status IN ('available','away')),
  opted_in   INTEGER NOT NULL DEFAULT 0,      -- backup staff must agree first
  active     INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS requests (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  category      TEXT NOT NULL,
  description   TEXT NOT NULL,
  booking_ref   TEXT NOT NULL,                -- a claim by the customer, NOT proof
  state         TEXT NOT NULL,                -- routing|accepted|active|completed|cancelled|unavailable
  tier          TEXT NOT NULL DEFAULT 'primary',
  tier_deadline INTEGER,                      -- when to move to the next step
  assigned_to   TEXT,
  resolved      INTEGER,                      -- 1 yes, 0 no, NULL not recorded
  created_at    INTEGER NOT NULL,
  accepted_at   INTEGER,
  ended_at      INTEGER
);

-- The database itself refuses to give one person two open requests.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_request_per_person
  ON requests (org_id, assigned_to) WHERE state IN ('accepted','active');
CREATE INDEX IF NOT EXISTS requests_by_state ON requests (org_id, state);

-- Who was asked, and what they said. The primary key means asking the same
-- person about the same request twice cannot create a second record.
CREATE TABLE IF NOT EXISTS offers (
  request_id TEXT NOT NULL,
  staff_id   TEXT NOT NULL,
  declined   INTEGER NOT NULL DEFAULT 0,
  offered_at INTEGER NOT NULL,
  PRIMARY KEY (request_id, staff_id)
);

-- Audit history. The code only ever adds rows here.
CREATE TABLE IF NOT EXISTS events (
  n          INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id     TEXT NOT NULL,
  request_id TEXT,
  staff_id   TEXT,
  type       TEXT NOT NULL,
  detail     TEXT,
  at         INTEGER NOT NULL
);`;

export const hash = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex');
export const newSecret = () => crypto.randomBytes(24).toString('base64url');

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

// Copies the staff list from the config file into the database.
// Returns [{ id, name, role, key }] for people who got a new sign-in key. The
// key is only known at this moment; afterwards only its hash exists.
export function syncStaff(db, org, { newKeys = false } = {}) {
  const issued = [];
  db.prepare('UPDATE staff SET active = 0 WHERE org_id = ?').run(org.id);
  for (const s of org.staff) {
    const exists = db.prepare('SELECT 1 FROM staff WHERE org_id = ? AND id = ?').get(org.id, s.id);
    const key = !exists || newKeys ? newSecret() : null;
    const cats = JSON.stringify(s.categories || []);
    if (exists) {
      db.prepare('UPDATE staff SET name = ?, role = ?, categories = ?, active = 1 WHERE org_id = ? AND id = ?')
        .run(s.name, s.role, cats, org.id, s.id);
      if (key) db.prepare('UPDATE staff SET key_hash = ? WHERE org_id = ? AND id = ?').run(hash(key), org.id, s.id);
    } else {
      db.prepare('INSERT INTO staff (org_id, id, name, role, categories, key_hash) VALUES (?, ?, ?, ?, ?, ?)')
        .run(org.id, s.id, s.name, s.role, cats, hash(key));
    }
    if (key) issued.push({ id: s.id, name: s.name, role: s.role, key });
  }
  return issued;
}
