// restore.js
// Puts a backup back:  npm run restore -- data/backups/liveconnect-....db
// Stop liveConnect first. What you had is kept next to it, so this can be undone.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBackup } from './records.js';

const target = process.env.LIVECONNECT_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'liveconnect.db');
const from = process.argv[2];
const stop = (why) => { console.error(`\n  ${why}\n`); process.exit(1); };
if (!from || !fs.existsSync(from)) stop('Say which backup: npm run restore -- data/backups/NAME.db');
const port = Number(process.env.PORT || 8080);
const running = await new Promise((done) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); done(true); }); s.on('error', () => done(false)); });
if (running) stop(`Something is running on port ${port}. Stop liveConnect first (Control C), then try again.`);
let inside;
try { inside = checkBackup(from); } catch (err) { stop(`That is not a usable backup. ${err.message}`); }
const mark = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
for (const end of ['', '-wal', '-shm']) if (fs.existsSync(target + end)) fs.renameSync(target + end, `${target}.before-${mark}${end}`);
fs.copyFileSync(from, target);
console.log(`\n  Done. ${inside.people} people and ${inside.requests} requests are back. Start liveConnect again.\n  What you had before: ${target}.before-${mark}\n`);
