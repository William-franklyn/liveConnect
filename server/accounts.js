// accounts.js
// Who may sign in, and what they may do. Until the company has an owner account,
// liveConnect runs as a demo with a shared PIN. Creating the owner switches the
// PIN off for good and everybody signs in as themselves.
//
//   owner    everything, including other managers, exports, backups and settings
//   manager  the staff on their team, records, activity, insights and the log
//   staff    their own dashboard

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { BY_LINK, hash, isEmail, newSecret } from './db.js';

const DAY = 24 * 60 * 60_000;
const scrypt = promisify(crypto.scrypt);
const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const RANK = { staff: 0, manager: 1, owner: 2 };
export const KEEP_SIGNED_IN = 30; // days without a visit
const COMMON = ['password', '12345', 'qwerty', 'liveconnect', 'welcome', 'letmein', 'abc123', '11111', '00000'];

async function seal(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64')}:${(await scrypt(password, salt, 32, COST)).toString('base64')}`;
}
async function matches(password, sealed) {
  // For an unknown email we do the same slow work, so the time it takes does
  // not tell anybody which emails have an account.
  const [salt, key] = (sealed || `${'A'.repeat(22)}==:${'A'.repeat(43)}=`).split(':').map((x) => Buffer.from(x, 'base64'));
  const same = crypto.timingSafeEqual(await scrypt(String(password), salt, 32, COST), key);
  return !!sealed && same;
}
function checkPassword(password, { name = '', email = '' } = {}) {
  const p = String(password ?? '');
  const low = p.toLowerCase();
  if (p.length < 10) throw new Error('Use at least 10 characters for the password.');
  if (p.length > 200) throw new Error('That password is too long.');
  const weak = COMMON.some((w) => low.includes(w) && p.length < w.length + 6) || new Set(low).size < 5 || low === email.toLowerCase() || (name.length > 3 && low.replace(/\d+$/, '') === name.toLowerCase().replace(/\s/g, ''));
  if (weak) throw new Error('That password is easy to guess. Try three or four words in a row.');
  return p;
}

export class Accounts {
  constructor(desk) {
    this.desk = desk;
    this.db = desk.db;
    this.org = desk.org.id;
    desk.managed = () => this.managed();
  }
  managed() {
    return !!this.db.prepare("SELECT 1 FROM staff WHERE org_id = ? AND active = 1 AND access = 'owner' AND password IS NOT NULL").get(this.org);
  }
  byEmail(email) {
    return this.db.prepare('SELECT * FROM staff WHERE org_id = ? AND active = 1 AND step < ? AND lower(email) = lower(?)').get(this.org, BY_LINK, String(email ?? '').trim());
  }

  // ---------------- signing in ----------------
  async createOwner({ name, email, password } = {}, seen) {
    if (this.managed()) throw new Error('This company already has an owner.');
    const to = String(email ?? '').trim();
    if (!isEmail(to)) throw new Error('Please check your email address.');
    checkPassword(password, { name: String(name ?? ''), email: to });
    const sealed = await seal(password);
    if (this.managed()) throw new Error('This company already has an owner.'); // someone was faster while we worked
    const other = this.byEmail(to);
    const id = other?.id ?? this.desk.addPerson(name, 0, { role: 'Owner', email: to });
    this.db.prepare("UPDATE staff SET access = 'owner', password = ?, email = ? WHERE org_id = ? AND id = ?").run(sealed, to, this.org, id);
    return this.open(id, seen);
  }
  // Returns { key, person }, or null. It never says which part was wrong.
  async signIn(email, password, seen) {
    const s = this.byEmail(email);
    if (!(await matches(password, s?.password))) return null;
    const now = this.desk.staff(s.id);
    if (now?.password !== s.password) return null; // removed or changed while we worked
    return this.open(s.id, seen);
  }
  open(staffId, { ip = '', agent = '' } = {}, now = Date.now()) {
    const key = newSecret();
    this.db.prepare('INSERT INTO sessions (key_hash, org_id, staff_id, ip, agent, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(hash(key), this.org, staffId, ip, String(agent).slice(0, 200), now, now);
    return { key, person: this.desk.staff(staffId) };
  }
  // The person behind a cookie, or null.
  session(key, now = Date.now()) {
    if (!key) return null;
    const s = this.db.prepare('SELECT * FROM sessions WHERE org_id = ? AND key_hash = ?').get(this.org, hash(key));
    if (!s || now - s.seen_at > KEEP_SIGNED_IN * DAY) return null;
    const person = this.desk.staff(s.staff_id);
    if (!person?.password) return null;
    if (now - s.seen_at > 60_000) this.db.prepare('UPDATE sessions SET seen_at = ? WHERE key_hash = ?').run(now, s.key_hash);
    return { person, keyHash: s.key_hash };
  }
  close(keyHash) { this.db.prepare('DELETE FROM sessions WHERE org_id = ? AND key_hash = ?').run(this.org, keyHash); }
  // Every browser, and the phone keys too: a lost phone must not stay signed in.
  closeAll(staffId, { phones = true } = {}) {
    this.db.prepare('DELETE FROM sessions WHERE org_id = ? AND staff_id = ?').run(this.org, staffId);
    this.db.prepare('DELETE FROM doors WHERE org_id = ? AND staff_id = ?').run(this.org, staffId);
    if (phones) this.db.prepare('DELETE FROM phones WHERE org_id = ? AND staff_id = ?').run(this.org, staffId);
  }

  // ---------------- links to choose a password ----------------
  // For a new person and for a forgotten password. Works once.
  door(staffId, days = 7, now = Date.now()) {
    const key = newSecret();
    this.db.prepare('DELETE FROM doors WHERE org_id = ? AND (staff_id = ? OR expires_at < ?)').run(this.org, staffId, now);
    this.db.prepare('INSERT INTO doors (key_hash, org_id, staff_id, expires_at) VALUES (?, ?, ?, ?)').run(hash(key), this.org, staffId, now + days * DAY);
    return key;
  }
  behind(key, now = Date.now()) {
    const d = this.db.prepare('SELECT * FROM doors WHERE org_id = ? AND key_hash = ? AND expires_at > ?').get(this.org, hash(String(key ?? '')), now);
    return d ? this.desk.staff(d.staff_id) : null;
  }
  async enter(key, password, seen) {
    const s = this.behind(key);
    if (!s) throw new Error('This link was used already or is too old. Ask for a new one.');
    checkPassword(password, s);
    const sealed = await seal(password);
    // Deleting the link is the test: of two people who press at once, one wins.
    const { changes } = this.db.prepare('DELETE FROM doors WHERE org_id = ? AND key_hash = ?').run(this.org, hash(String(key)));
    if (!changes || !this.desk.staff(s.id)) throw new Error('This link was used already or is too old. Ask for a new one.');
    this.closeAll(s.id, { phones: !!s.password }); // a new password ends every older sign-in
    this.db.prepare('UPDATE staff SET password = ? WHERE org_id = ? AND id = ?').run(sealed, this.org, s.id);
    return this.open(s.id, seen);
  }

  // ---------------- who may change whom ----------------
  // Managers look after staff. Only an owner touches managers and owners.
  mayManage(actor, target) {
    if (actor.access === 'owner') return true;
    return actor.access === 'manager' && (!target || target.access === 'staff');
  }
  setAccess(actor, id, access) {
    const s = this.desk.staff(String(id));
    if (!s || s.access === access) return false;
    if (!(access in RANK)) throw new Error('Choose what this person may do.');
    if (actor.access !== 'owner') throw new Error('Only an owner can do that.');
    this.keepOneOwner(s);
    this.db.prepare('UPDATE staff SET access = ? WHERE org_id = ? AND id = ?').run(access, this.org, s.id);
    return true;
  }
  keepOneOwner(s) {
    const owners = this.db.prepare("SELECT COUNT(*) n FROM staff WHERE org_id = ? AND active = 1 AND access = 'owner' AND password IS NOT NULL").get(this.org).n;
    if (s.access === 'owner' && s.password && owners < 2) throw new Error('The company needs at least one owner. Make someone else an owner first.');
  }
  // Email is how people sign in, so two people cannot share one.
  freeEmail(email, id = null) {
    const other = email && this.byEmail(email);
    if (other && other.id !== id) throw new Error(`${other.name} already uses that email address.`);
  }
  // What the Team page shows about each person.
  details(now = Date.now()) {
    const sessions = this.db.prepare('SELECT staff_id, COUNT(*) n, MAX(seen_at) seen FROM sessions WHERE org_id = ? AND seen_at > ? GROUP BY staff_id').all(this.org, now - KEEP_SIGNED_IN * DAY);
    const bySession = new Map(sessions.map((x) => [x.staff_id, x]));
    const invited = new Set(this.db.prepare('SELECT staff_id FROM doors WHERE org_id = ? AND expires_at > ?').all(this.org, now).map((x) => x.staff_id));
    return this.desk.team().map((p) => {
      const s = this.desk.staff(p.id);
      return { ...p, access: s.access, account: s.password ? 'active' : invited.has(p.id) ? 'invited' : 'none', seen: bySession.get(p.id)?.seen ?? null, devices: bySession.get(p.id)?.n ?? 0, phones: this.desk.ringable(p.id).length, online: this.desk.isOnline(p.id), available: s.status === 'available' };
    });
  }
  forget(now = Date.now()) {
    this.db.prepare('DELETE FROM sessions WHERE org_id = ? AND seen_at < ?').run(this.org, now - KEEP_SIGNED_IN * DAY);
    this.db.prepare('DELETE FROM doors WHERE org_id = ? AND expires_at < ?').run(this.org, now);
  }
}
export const atLeast = (actor, access) => !!actor && RANK[actor.access] >= RANK[access];
