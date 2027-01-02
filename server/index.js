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
import { startRelay } from './relay.js';
import { startTunnel, INSTALL_HELP } from './tunnel.js';
import { findTailscale, startFunnel } from './tailscale.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8080' },
    'https-port': { type: 'string', default: '8443' },
    config: { type: 'string', default: path.join(ROOT, 'config', 'demo.json') },
    url: { type: 'string' },
    online: { type: 'boolean', default: false },
    'new-keys': { type: 'boolean', default: false },
    'owner-link': { type: 'boolean', default: false },
  },
});

// STUN tells a browser its public address so two networks can connect directly.
// When they refuse, a relay passes the call on. See relay.js.
const iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const relay = await startRelay(iceServers);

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
  console.log(app.accounts.managed() ? '             Everyone signs in with their own email and password.\n' : `             PIN ${ADMIN_PIN}, for the demo. Create your owner account on http://localhost:${port}/manage\n`);
  console.log(`  ACTIVITY : http://localhost:${port}/activity\n             Every ring, how long it took and who answered. Silent.\n`);
  if (online) console.log(`  STAFF APP: ${new URL(customerUrl).origin}/app\n             For staff phones. Get the code from the admin page.\n`);
  if (relay === 'off') console.log('  Relay : off. Voice and video can fail between some networks, often in another country. Chat works. See "Strict networks" in docs/GUIDE.md.\n');
  if (org.escalation) console.log(`  Escalation : email ${notify.hasEmail ? 'on' : 'off'}, Slack ${notify.hasSlack ? 'on' : 'off'}. Set them up in .env, see docs/GUIDE.md.\n`);
  console.log(await QRCode.toString(customerUrl, { type: 'terminal', small: true }));
}

app.server.listen(port, () => {
  console.log(`\n  liveConnect for ${org.name}`);
  if (args['new-keys']) {
    console.log('\n  Private staff links, for staff who join from outside. Shown only now:');
    for (const k of app.issuedKeys) console.log(`    ${k.name.padEnd(16)} /staff#key=${k.key}`);
  }
  if (args['owner-link']) {
    const door = app.ownerLink();
    console.log(door ? `\n  New password for ${door.name}. Works once, for 1 day:\n    http://localhost:${port}${door.path}\n` : '\n  There is no owner account yet.\n');
  }
  const [wifi] = listInterfaces();
  if (fixed) return showLinks(`${fixed}/help`, 'Your permanent address. Keep the program that provides it running.', true);
  // The Wi-Fi link works at once. With --online the public one replaces it later.
  const soon = args.online ? 'The public link is on its way. Until then this code works on the same Wi-Fi.' : '';
  if (wifi) showLinks(`https://${wifi.ip}:${securePort}/help`, 'Same Wi-Fi only. Accept the one-time warning.', false, soon);
  else showLinks(`http://localhost:${port}/help`, 'No Wi-Fi found, so this only works on this laptop.', false, soon);
  if (args.online) goOnline();
});
app.secureServer.listen(securePort);

let tunnel = null;
let stopping = false;
const online = (url, state, ok) => {
  const problem = state === 'blocked' ? 'This Wi-Fi does not find the public link. On the phone, use mobile data or change its Wi-Fi DNS to 1.1.1.1.'
    : state === 'unknown' ? 'The public link never became ready. Stop and start again.' : '';
  if (!stopping) return showLinks(`${url}/help`, problem || ok, true, problem);
};

async function goOnline() {
  const file = await findTailscale();
  if (!file) return useCloudflare();
  console.log('  Getting your permanent address from Tailscale.');
  tunnel = startFunnel(file, port, {
    onApprove: (page) => console.log(`\n  One time only: allow public links for this laptop. Open this page:\n  ${page}\n`),
    onUrl: async (url) => online(url, await linkState(new URL(url).hostname), 'Ready. This address stays the same every time.'),
    onExit: (why, worked) => {
      if (stopping) return;
      console.log(`  Tailscale stopped: ${why}`);
      if (!worked) useCloudflare();
    },
  });
}

function useCloudflare() {
  console.log('  Getting a public link from Cloudflare.');
  tunnel = startTunnel(port, {
    onUrl: async (url) => {
      console.log('  Got it. Cloudflare is slow to publish new links at the moment. It can take 2 to 20 minutes.');
      console.log('  Do not restart, because a new link starts the wait again.');
      console.log('  For an address that never changes and has no wait, see "Alerts on phones" in docs/GUIDE.md.\n');
      const began = Date.now();
      const clock = setInterval(() => console.log(`  Still waiting, ${Math.round((Date.now() - began) / 60_000)} min.`), 120_000);
      const state = await linkState(new URL(url).hostname);
      clearInterval(clock);
      online(url, state, 'Ready. Works from anywhere until you stop.');
    },
    onExit: (err) => {
      if (stopping || !err) return;
      console.log(err.code === 'ENOENT' ? INSTALL_HELP : `  Public link stopped: ${err.message}`);
    },
  });
}

process.on('SIGINT', async () => {
  stopping = true;
  tunnel?.kill();
  await app.close();
  process.exit(0);
});
