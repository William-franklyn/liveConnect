// reach.js
// Is a public link ready to be opened?
//
// A new address needs time before the internet knows it. If a phone or laptop
// asks too early, it hears "no such name" and keeps repeating that for minutes,
// even after the link works. So we never ask the Wi-Fi first. We ask the name
// servers that are in charge of the address, which do not remember old answers,
// and only show the QR code once the name exists.

import dns from 'node:dns/promises';

let inCharge = null;
async function nameExists(host) {
  const zone = host.split('.').slice(-2).join('.');
  try {
    if (!inCharge) {
      const names = (await dns.resolveNs(zone)).slice(0, 2);
      inCharge = new dns.Resolver({ timeout: 3000, tries: 1 });
      inCharge.setServers((await Promise.all(names.map((n) => dns.resolve4(n)))).flat());
    }
    return (await inCharge.resolve4(host)).length > 0;
  } catch (err) {
    if (zone === 'trycloudflare.com' && ['ENOTFOUND', 'ENODATA'].includes(err.code)) return false;
  }
  // Some networks only allow their own name server. Then ask over HTTPS.
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
  return ((await res.json()).Answer || []).length > 0;
}

// 'ready'   : the name exists and this Wi-Fi can find it
// 'blocked' : the name exists, but this Wi-Fi does not find it
// 'unknown' : it did not appear in time
export async function linkState(host, { exists = nameExists, local = (h) => dns.lookup(h), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 360 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (await exists(host).catch(() => false)) {
      for (let j = 0; j < 3; j++) {
        try { await local(host); return 'ready'; } catch { await sleep(2000); }
      }
      return 'blocked';
    }
    await sleep(5000);
  }
  return 'unknown';
}
