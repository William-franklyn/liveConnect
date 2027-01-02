// db.js
// Storage: one SQLite file, using the SQLite built into Node (no extra install).
// Every row belongs to an organization (org_id), so adding a second company
// later does not mean redesigning the tables.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS companies (org_id TEXT PRIMARY KEY, language TEXT NOT NULL, guests TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS photos (org_id TEXT NOT NULL, staff_id TEXT NOT NULL, id TEXT NOT NULL UNIQUE, jpeg BLOB NOT NULL, PRIMARY KEY (org_id, staff_id));
CREATE TABLE IF NOT EXISTS staff (
  org_id     TEXT NOT NULL,
  id         TEXT NOT NULL,
  name       TEXT NOT NULL,
  step       INTEGER NOT NULL,                -- position in the chain, 0 is asked first
  categories TEXT NOT NULL DEFAULT '[]',      -- [] means "all categories"
  key_hash   TEXT NOT NULL UNIQUE,            -- we never store the key itself
  status     TEXT NOT NULL DEFAULT 'away' CHECK (status IN ('available','away')),
  opted_in   INTEGER NOT NULL DEFAULT 0,      -- used by steps marked mustAgree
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
  state         TEXT NOT NULL,                -- routing|held|accepted|active|completed|cancelled|unavailable
  step          INTEGER NOT NULL DEFAULT 0,   -- how far along the chain it has gone
  step_deadline INTEGER,                      -- when to move to the next step
  assigned_to   TEXT,
  held_by       TEXT,                         -- whose line this customer is in
  held_at       INTEGER,
  agreed_terms  TEXT,                         -- which version of the terms the customer agreed to
  language      TEXT,                         -- what the customer speaks and reads
  ip            TEXT,                         -- internet address, forgotten after 90 days
  device        TEXT,                         -- fingerprint of a random cookie, same 90 days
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

-- People staff blocked. By device, because everyone on a hotel's Wi-Fi shares
-- one internet address. "network" = also that whole address, for a short time.
CREATE TABLE IF NOT EXISTS blocks (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  request_id TEXT NOT NULL,
  staff_id   TEXT NOT NULL,
  device     TEXT,
  ip         TEXT,
  network    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Phones that staff connected. "push" is where that phone receives alerts.
CREATE TABLE IF NOT EXISTS phones (
  key_hash   TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  staff_id   TEXT NOT NULL,
  push       TEXT,
  created_at INTEGER NOT NULL
);

-- A staff member quietly asking other people in the company for help.
CREATE TABLE IF NOT EXISTS escalations (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL,
  request_id   TEXT NOT NULL,
  asked_by     TEXT NOT NULL,
  note         TEXT NOT NULL,                 -- private, never shown to the customer
  state        TEXT NOT NULL,                 -- open|ready|done|closed|expired
  taken_invite TEXT,                          -- which link won
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);

-- One link per person. Like every key here, only its hash is stored.
CREATE TABLE IF NOT EXISTS invites (
  token_hash    TEXT PRIMARY KEY,
  escalation_id TEXT NOT NULL,
  name          TEXT NOT NULL,                -- empty for Slack: whoever joins types it
  label         TEXT NOT NULL,
  channel       TEXT NOT NULL,                -- email|slack|link
  delivery      TEXT NOT NULL                 -- sending|sent|failed|copy
);

-- What was promised after a call: news by email, or a call at a set time. The
-- token is the end of the customer's link. It only opens a new call or lets
-- them say "it works", so it is kept readable for the Copy link button.
CREATE TABLE IF NOT EXISTS followups (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  request_id TEXT NOT NULL,
  token      TEXT NOT NULL UNIQUE,
  staff_id   TEXT,                            -- who promised. NULL: nobody answered, so anyone
  kind       TEXT NOT NULL,                   -- posted|call
  email      TEXT NOT NULL,
  call_at    INTEGER,
  zone       TEXT NOT NULL,                   -- the customer's time zone, for the email
  state      TEXT NOT NULL,                   -- open|sent|fixed|done
  note       TEXT NOT NULL,
  reminded   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  UNIQUE (org_id, request_id)
);

-- What was written and, with captions on, said. Only for customers who agreed to
-- terms that say so (see SAVES_FROM in desk.js). Deleted after 12 months.
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id      TEXT NOT NULL,
  request_id  TEXT NOT NULL,
  at          INTEGER NOT NULL,
  by_staff    TEXT,                           -- NULL: the customer
  name        TEXT,
  text        TEXT NOT NULL,
  translation TEXT,
  spoken      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_by_request ON messages (org_id, request_id);

-- What the AI in the owner's browser noted. "about" is a request id, or
-- "story:2026-12" for a whole period.
CREATE TABLE IF NOT EXISTS ai_notes (
  org_id TEXT NOT NULL,
  about  TEXT NOT NULL,
  json   TEXT NOT NULL,
  at     INTEGER NOT NULL,
  PRIMARY KEY (org_id, about)
);

-- Signed-in browsers. The cookie holds the key, we only keep its hash.
CREATE TABLE IF NOT EXISTS sessions (
  key_hash   TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  staff_id   TEXT NOT NULL,
  ip         TEXT NOT NULL,
  agent      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at    INTEGER NOT NULL
);
-- One-time links to choose a password.
CREATE TABLE IF NOT EXISTS doors (
  key_hash   TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  staff_id   TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- Who changed or looked at what. by_name is a copy, so the log still makes
-- sense after a person is removed.
CREATE TABLE IF NOT EXISTS audit (
  n       INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id  TEXT NOT NULL,
  at      INTEGER NOT NULL,
  by_id   TEXT,
  by_name TEXT NOT NULL,
  action  TEXT NOT NULL,
  about   TEXT NOT NULL,
  detail  TEXT NOT NULL,
  ip      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_by_time ON audit (org_id, at);

-- What happened to each request. The code only ever adds rows here.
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
  upgrade(db);
  db.exec(SCHEMA);
  addColumns(db);
  db.exec('PRAGMA user_version = 2;');
  return db;
}

// Version 1 only knew "primary" and "backup". This reshapes an existing file
// for the step chain and keeps its history and sign-in keys. syncStaff() then
// puts everyone on the right step.
// Older databases miss the newest columns.
function addColumns(db) {
  const added = {
    // needs_time: staff said it takes longer. again_of: the promise this call came from.
    // direct: it goes to one person first, for a minute, before everyone else rings.
    requests: { held_by: 'TEXT', held_at: 'INTEGER', agreed_terms: 'TEXT', ip: 'TEXT', device: 'TEXT', language: 'TEXT', needs_time: 'INTEGER NOT NULL DEFAULT 0', again_of: 'TEXT', direct: 'INTEGER NOT NULL DEFAULT 0' },
    staff: { job: "TEXT NOT NULL DEFAULT ''", email: "TEXT NOT NULL DEFAULT ''", // what they do, and where to write when they cannot be rung
      access: "TEXT NOT NULL DEFAULT 'staff'", password: 'TEXT' }, // see accounts.js. Only a slow hash of the password
    escalations: { taken_by: 'TEXT' }, // who the call goes to
    invites: { staff_id: 'TEXT' }, // someone in the system, who can be rung
  };
  for (const [table, columns] of Object.entries(added)) {
    const have = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((c) => c.name));
    for (const [name, type] of Object.entries(columns)) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

function upgrade(db) {
  const isOld = db.prepare("SELECT 1 FROM pragma_table_info('staff') WHERE name = 'role'").get();
  if (!isOld) return;
  db.exec(`BEGIN;
    CREATE TABLE staff_new (org_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, step INTEGER NOT NULL,
      categories TEXT NOT NULL DEFAULT '[]', key_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'away' CHECK (status IN ('available','away')),
      opted_in INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (org_id, id));
    INSERT INTO staff_new SELECT org_id, id, name, 0, categories, key_hash, status, opted_in, active FROM staff;
    DROP TABLE staff;
    ALTER TABLE staff_new RENAME TO staff;
    ALTER TABLE requests DROP COLUMN tier;
    ALTER TABLE requests RENAME COLUMN tier_deadline TO step_deadline;
    ALTER TABLE requests ADD COLUMN step INTEGER NOT NULL DEFAULT 0;
    COMMIT;`);
}

// Catches typing mistakes in a settings file and says where they are.
export function checkOrg(org) {
  const fail = (why) => { throw new Error(`Settings file: ${why}`); };
  if (!org.id || !org.name) fail('"id" and "name" are needed.');
  if (!Object.keys(org.categories || {}).length) fail('add at least one category.');
  if (!org.steps?.length) fail('add at least one step.');
  const ids = new Set();
  org.steps.forEach((step, i) => {
    const where = `step ${i + 1} (${step.name || 'no name'})`;
    if (!step.name) fail(`${where} needs a "name".`);
    if (!(step.seconds > 0)) fail(`${where} needs "seconds" above 0.`);
    if (!step.people?.length) fail(`${where} needs at least one person.`);
    for (const p of step.people) {
      if (!p.id || !p.name) fail(`everyone in ${where} needs an "id" and a "name".`);
      if (ids.has(p.id)) fail(`the id "${p.id}" is used twice.`);
      ids.add(p.id);
      for (const c of p.categories || []) if (!org.categories[c]) fail(`${p.id} has an unknown category "${c}".`);
    }
  });
  const helpers = org.escalation?.people || [];
  if (org.escalation && !helpers.length) fail('"escalation" needs at least one person, or remove it.');
  for (const p of helpers) {
    if (!p.name) fail('everyone under "escalation" needs a "name".');
    if (p.email && !isEmail(p.email)) fail(`the email of ${p.name} does not look right.`);
  }
  return org;
}

// People who join through a link are not part of the chain. This number is far
// above any real step, so routing never picks them by itself.
export const BY_LINK = 1000;
// People in the system who never get customers directly. They only ring when a
// colleague in a call picks them. Routing stops long before this number too.
export const ON_ASK = 999;
export const isEmail = (v) => typeof v === 'string' && v.length <= 120 && /^[^\s@,;:<>"()]+@[^\s@,;:<>"()]+$/.test(v);

// Everyone in the chain, each with the number of their step.
export const everyone = (org) => org.steps.flatMap((s, step) => s.people.map((p) => ({ ...p, step })));

// Copies the staff list from the config file into the database.
// Returns [{ id, name, key }] for people who got a new sign-in key. The
// key is only known at this moment; afterwards only its hash exists.
export function syncStaff(db, org, { newKeys = false } = {}) {
  // People typed in on the sign-in page (their id starts with "new-") are not in
  // the settings file, so they stay unless their step no longer exists.
  const issued = [];
  // A company with an owner manages its team in the app. The settings file was
  // only the starting list, so it may not undo what they changed.
  if (db.prepare("SELECT 1 FROM staff WHERE org_id = ? AND active = 1 AND access = 'owner' AND password IS NOT NULL").get(org.id)) {
    db.prepare('UPDATE staff SET step = ? WHERE org_id = ? AND step >= ? AND step < ?').run(org.steps.length - 1, org.id, org.steps.length, ON_ASK);
    return issued;
  }
  if (newKeys) db.prepare('DELETE FROM phones WHERE org_id = ?').run(org.id);
  db.prepare("UPDATE staff SET active = 0 WHERE org_id = ? AND step < ? AND ((id NOT LIKE 'new-%' AND id NOT LIKE 'ask-%') OR (step >= ? AND step < ?))").run(org.id, BY_LINK, org.steps.length, ON_ASK);
  // The specialists in the settings file are only the starting list. After that
  // the admin page decides, so a person removed there does not come back.
  for (const p of org.escalation?.people || []) {
    const id = `ask-${p.name.toLowerCase()}`;
    db.prepare('INSERT INTO staff (org_id, id, name, step, key_hash, job, email) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (org_id, id) DO NOTHING').run(org.id, id, p.name, ON_ASK, hash(newSecret()), p.label || '', p.email || '');
    if (p.email) db.prepare("UPDATE staff SET email = ? WHERE org_id = ? AND id = ? AND email = ''").run(p.email, org.id, id);
  }
  for (const s of everyone(org)) {
    const exists = db.prepare('SELECT 1 FROM staff WHERE org_id = ? AND id = ?').get(org.id, s.id);
    const key = !exists || newKeys ? newSecret() : null;
    const cats = JSON.stringify(s.categories || []);
    if (exists) {
      db.prepare('UPDATE staff SET name = ?, step = ?, categories = ?, active = 1 WHERE org_id = ? AND id = ?')
        .run(s.name, s.step, cats, org.id, s.id);
      if (key) db.prepare('UPDATE staff SET key_hash = ? WHERE org_id = ? AND id = ?').run(hash(key), org.id, s.id);
    } else {
      db.prepare('INSERT INTO staff (org_id, id, name, step, categories, key_hash) VALUES (?, ?, ?, ?, ?, ?)')
        .run(org.id, s.id, s.name, s.step, cats, hash(key));
    }
    if (key) issued.push({ id: s.id, name: s.name, key });
  }
  return issued;
}
