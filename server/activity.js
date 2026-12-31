// activity.js
// What the owner sees: every time customers' requests rang, how long it took,
// who picked up and who did not. It is read from the event history, so nothing
// extra has to be stored. Customer names and messages are left out on purpose.

const DAY = 24 * 60 * 60_000;
const STARTS = new Set(['request.created', 'request.retried', 'request.released', 'request.unheld']);
const ENDS = { 'request.accepted': 'answered', 'request.unavailable': 'missed', 'request.cancelled': 'left' };

export function activity(db, org, { days = 1, now = Date.now() } = {}) {
  const slowMs = (org.slowSeconds || 40) * 1000;
  const names = new Map(db.prepare('SELECT id, name FROM staff WHERE org_id = ?').all(org.id).map((s) => [s.id, s.name]));
  const topics = new Map(db.prepare('SELECT id, category FROM requests WHERE org_id = ?').all(org.id).map((r) => [r.id, org.categories[r.category] || r.category]));
  const ips = new Map(db.prepare('SELECT id, ip FROM requests WHERE org_id = ?').all(org.id).map((r) => [r.id, r.ip]));
  const events = db.prepare('SELECT * FROM events WHERE org_id = ? AND request_id IS NOT NULL AND at > ? ORDER BY n').all(org.id, now - (days + 1) * DAY);

  // One ring = from the moment a customer starts waiting until that wait is over.
  const rings = [];
  const open = new Map(); // request id -> the ring that is going on
  for (const e of events) {
    let ring = open.get(e.request_id);
    if (STARTS.has(e.type)) {
      if (ring?.held) Object.assign(ring, { state: 'back', end: e.at });
      ring = { id: e.n, topic: topics.get(e.request_id), ip: ips.get(e.request_id), at: e.at, state: 'waiting', end: null, by: null, again: e.type !== 'request.created', asked: new Map() };
      open.set(e.request_id, ring);
      rings.push(ring);
    } else if (!ring) continue;
    else if (e.type === 'request.offered') ring.asked.set(e.staff_id, { at: e.at, declined: null });
    else if (e.type === 'request.declined') ring.asked.set(e.staff_id, { at: ring.asked.get(e.staff_id)?.at ?? e.at, declined: e.at });
    else if (e.type === 'request.held') Object.assign(ring, { state: 'held', held: { by: e.staff_id, at: e.at } });
    else if (ENDS[e.type]) {
      Object.assign(ring, { state: ENDS[e.type], end: e.at, by: e.type === 'request.accepted' ? e.staff_id : null });
      open.delete(e.request_id);
    }
  }

  const people = new Map();
  const list = rings.filter((r) => r.at > now - days * DAY).map((r) => {
    const until = r.end ?? now;
    const reacted = r.held?.at ?? until; // being put in a line counts as an answer to the ringing
    const asked = [...r.asked].map(([id, a]) => {
      const result = id === r.by || id === r.held?.by ? 'answered' : a.declined ? 'declined' : r.state === 'waiting' ? 'ringing' : 'no answer';
      const seconds = Math.round(((a.declined ?? reacted) - a.at) / 1000);
      // A colleague being faster is not a miss. Only count long rings.
      const missed = result === 'no answer' && (r.state === 'missed' || (reacted - a.at) >= slowMs);
      const p = people.get(id) || { name: names.get(id) || 'Removed', rang: 0, answered: 0, declined: 0, missed: 0 };
      p.rang++;
      if (result === 'answered') p.answered++;
      if (result === 'declined') p.declined++;
      if (missed) p.missed++;
      people.set(id, p);
      return { name: p.name, result, seconds };
    });
    return { id: r.id, topic: r.topic, ip: r.ip, at: r.at, state: r.state, again: r.again, seconds: Math.round((until - r.at) / 1000), slow: reacted - r.at >= slowMs, held: r.held ? { name: names.get(r.held.by) || 'Removed', seconds: Math.round((r.held.at - r.at) / 1000) } : null, by: r.by && (names.get(r.by) || 'Removed'), asked };
  });

  const waits = list.filter((r) => r.state === 'answered').map((r) => r.seconds).sort((a, b) => a - b);
  return {
    now, slowSeconds: slowMs / 1000,
    totals: {
      rings: list.length,
      answered: waits.length,
      missed: list.filter((r) => r.state === 'missed').length,
      left: list.filter((r) => r.state === 'left').length,
      slow: list.filter((r) => r.slow).length,
      usualSeconds: waits.length ? waits[Math.floor((waits.length - 1) / 2)] : null,
    },
    people: [...people.values()].sort((a, b) => b.missed - a.missed || b.rang - a.rang),
    rings: list.reverse().slice(0, 200),
  };
}
