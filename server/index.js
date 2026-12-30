// index.js
// Starts liveConnect:  npm start -- [--port 8080] [--online] [--url https://...] [--new-keys] [--config config/demo.json]

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { createApp } from './app.js';
import { ADMIN_PIN } from './safety.js';
import { linkState } from './reach.js';
import { createNotifier } from './notify.js';
import { getCertificate } from './tls.js';
import { listInterfaces } from './net-utils.js';
import { startTunnel, INSTALL_HELP } from './tunnel.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8080' },
    'https-port': { type: 'string', default: '8443' },
    config: { type: 'string', default: path.join(ROOT, 'config', 'demo.json') },
    url: { type: 'string' },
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
const notify = createNotifier();
// --url: an address of your own that already leads to this port and never changes.
const fixed = args.url && URL.canParse(args.url) ? new URL(args.url).origin : null;
if (args.url && !fixed?.startsWith('https://')) {
  console.error('\n  --url needs a full address, like https://my-laptop.my-name.ts.net\n');
  process.exit(1);
}
let app;
try {
  app = createApp({ org, dbFile: path.join(ROOT, 'data', 'liveconnect.db'), newKeys: args['new-keys'], tls: getCertificate(), iceServers, notify });
} catch (err) {
  if (!err.message.startsWith('Settings file:')) throw err;
  console.error(`\n  ${err.message}\n`);
  process.exit(1);
}

for (const s of [app.server, app.secureServer]) {
  s.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${err.port} is already in use. Try --port or --https-port.` : err.message);
    process.exit(1);
  });
}

const port = Number(args.port);
const securePort = Number(args['https-port']);

// Prints the two links that matter, and a QR code for the customer one.
async function showLinks(customerUrl, note, online = false, problem = '') {
  app.setCustomerUrl(customerUrl, { online, note: problem });
  console.log(`\n  CUSTOMER : ${customerUrl}`);
  console.log(`             ${note}`);
  console.log(`  ADMIN    : http://localhost:${port}/admin`);
  console.log(`             PIN ${ADMIN_PIN}. Opens on this laptop.\n`);
  if (online) console.log(`  STAFF APP: ${new URL(customerUrl).origin}/app\n             For staff phones. Get the code from the admin page.\n`);
  if (org.escalation) console.log(`  Escalation : email ${notify.hasEmail ? 'on' : 'off'}, Slack ${notify.hasSlack ? 'on' : 'off'}. Set them up in .env, see README.\n`);
  console.log(await QRCode.toString(customerUrl, { type: 'terminal', small: true }));
}

app.server.listen(port, () => {
  console.log(`\n  liveConnect for ${org.name}`);
  if (args['new-keys']) {
    console.log('\n  Private staff links, for staff who join from outside. Shown only now:');
    for (const k of app.issuedKeys) console.log(`    ${k.name.padEnd(16)} /staff#key=${k.key}`);
  }
  const [wifi] = listInterfaces();
  if (args.url) showLinks(`${fixed}/help`, 'Your permanent address. Keep the program that provides it running.', true);
  else if (args.online) {
    app.setCustomerUrl('', { note: 'Getting your public link ready. This takes up to a minute.' });
    console.log('\n  Getting your public link. This takes a few seconds.');
  }
  else if (wifi) showLinks(`https://${wifi.ip}:${securePort}/help`, 'Same Wi-Fi only. Accept the one-time warning.');
  else showLinks(`http://localhost:${port}/help`, 'No Wi-Fi found, so this only works on this laptop.');
});
app.secureServer.listen(securePort);

let tunnel = null;
if (args.online && !fixed) {
  tunnel = startTunnel(port, {
    onUrl: async (url) => {
      console.log('  Got it. Waiting until the internet knows the new address, up to a minute.');
      const state = await linkState(new URL(url).hostname);
      const problem = state === 'blocked' ? 'This Wi-Fi does not find the link. On the phone, use mobile data or change its Wi-Fi DNS to 1.1.1.1.'
        : state === 'unknown' ? 'The link may not be ready yet. Wait a minute before you scan.' : '';
      showLinks(`${url}/help`, problem || 'Ready. Works from anywhere.', true, problem);
    },
    onExit: (err) => { if (!err) return; app.setCustomerUrl('', { note: 'The public link stopped. Look at the terminal for the reason.' }); console.log(err.code === 'ENOENT' ? INSTALL_HELP : `  Public link stopped: ${err.message}`); },
  });
}

process.on('SIGINT', async () => {
  tunnel?.kill();
  await app.close();
  process.exit(0);
});
