// index.js
// Starts liveConnect:  npm start -- [--port 8080] [--online] [--new-keys] [--config config/hotel.json]

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createApp } from './app.js';
import { getCertificate } from './tls.js';
import { listInterfaces } from './net-utils.js';
import { startTunnel, INSTALL_HELP } from './tunnel.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8080' },
    'https-port': { type: 'string', default: '8443' },
    config: { type: 'string', default: path.join(ROOT, 'config', 'hotel.json') },
    online: { type: 'boolean', default: false },
    'new-keys': { type: 'boolean', default: false },
  },
});

// STUN tells a browser its public address so two networks can connect directly.
// TURN relays the call when a strict network blocks that. Set it with variables.
const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
if (process.env.TURN_URL) {
  iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USERNAME || '', credential: process.env.TURN_CREDENTIAL || '' });
}

const org = JSON.parse(fs.readFileSync(args.config, 'utf8'));
const app = createApp({ org, dbFile: path.join(ROOT, 'data', 'liveconnect.db'), newKeys: args['new-keys'], tls: getCertificate(), iceServers });

for (const s of [app.server, app.secureServer]) {
  s.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${err.port} is already in use. Try --port or --https-port.` : err.message);
    process.exit(1);
  });
}

const port = Number(args.port);
const securePort = Number(args['https-port']);
app.server.listen(port, () => {
  const base = `http://localhost:${port}`;
  console.log(`\n  liveConnect for ${org.name}\n`);
  console.log(`  Customer page : ${base}/`);
  for (const i of listInterfaces()) console.log(`  Same Wi-Fi    : https://${i.ip}:${securePort}/   (accept the one-time warning)`);
  if (app.issuedKeys.length) {
    console.log('\n  Staff sign-in links. Private, one per person, shown only now:');
    for (const k of app.issuedKeys) console.log(`    ${k.name.padEnd(16)} ${k.role.padEnd(8)} ${base}/staff#key=${k.key}`);
  } else console.log('\n  Staff keys were issued earlier. Run with --new-keys to replace them.');
  console.log('');
});
app.secureServer.listen(securePort);

let tunnel = null;
if (args.online) {
  tunnel = startTunnel(port, {
    onUrl: async (url) => {
      console.log(`  Public link   : ${url}/`);
      console.log('  Staff can sign in there too: replace http://localhost in their link with this address.\n');
      console.log(await QRCode.toString(`${url}/`, { type: 'terminal', small: true }));
    },
    onExit: (err) => { if (err) console.log(err.code === 'ENOENT' ? INSTALL_HELP : `  Public link stopped: ${err.message}`); },
  });
}

process.on('SIGINT', async () => {
  tunnel?.kill();
  await app.close();
  process.exit(0);
});
