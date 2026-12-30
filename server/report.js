// report.js
// npm run report : the numbers a pilot business will ask about.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';

export function summarize(db, orgId) {
  const reqs = db.prepare('SELECT * FROM requests WHERE org_id = ?').all(orgId);
  const wentTo = (type) => new Set(db.prepare('SELECT DISTINCT request_id FROM events WHERE type = ? AND org_id = ?').all(type, orgId).map((r) => r.request_id));
  const accepted = wentTo('request.accepted');
  const escalated = wentTo('step.missed');
  // Requests where someone at the end of the chain (the manager) was asked.
  const askedLast = new Set(db.prepare(`SELECT DISTINCT o.request_id FROM offers o JOIN requests r ON r.id = o.request_id
    JOIN staff s ON s.org_id = r.org_id AND s.id = o.staff_id
    WHERE r.org_id = ? AND s.step = (SELECT MAX(step) FROM staff WHERE org_id = r.org_id AND active = 1 AND step < 1000)`).all(orgId).map((r) => r.request_id));
  const waits = db.prepare(`SELECT MIN(e.at) - r.created_at AS ms FROM events e JOIN requests r ON r.id = e.request_id
    WHERE e.type = 'request.accepted' AND r.org_id = ? GROUP BY r.id ORDER BY ms`).all(orgId).map((r) => r.ms);
  const ended = reqs.filter((r) => r.resolved !== null);
  return {
    requests: reqs.length,
    reachedAPerson: accepted.size,
    movedPastFirstStep: escalated.size,
    reachedTheLastStep: askedLast.size,
    rescuedByALaterStep: [...escalated].filter((id) => accepted.has(id)).length,
    handedToASpecialist: wentTo('escalation.handed_over').size,
    medianSecondsToPerson: waits.length ? Math.round(waits[Math.floor((waits.length - 1) / 2)] / 100) / 10 : null,
    markedResolved: ended.filter((r) => r.resolved === 1).length,
    markedUnresolved: ended.filter((r) => r.resolved === 0).length,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const db = openDb(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'liveconnect.db'));
  for (const { org_id } of db.prepare('SELECT DISTINCT org_id FROM requests').all()) {
    console.log(`\n${org_id}`);
    console.table(summarize(db, org_id));
  }
}
