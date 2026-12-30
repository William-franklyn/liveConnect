// reach.js
// Is a brand new public link ready to be scanned?
//
// A new address needs a moment before the internet knows it. If a phone asks too
// early, the Wi-Fi router hears "no such name" and may repeat that for many
// minutes, even after the link works. So we ask a public name service over HTTPS,
// not the router, and only show the QR code once the name exists.

import dns from 'node:dns/promises';

async function publicLookup(host) {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
  return ((await res.json()).Answer || []).length > 0;
}

// 'ready'   : the name exists and this Wi-Fi can find it
// 'blocked' : the name exists, but this Wi-Fi does not find it
// 'unknown' : we could not find out in time
export async function linkState(host, { exists = publicLookup, local = (h) => dns.lookup(h), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tries = 20 } = {}) {
  for (let i = 0; i < tries; i++) {
    await sleep(3000);
    if (!(await exists(host).catch(() => false))) continue;
    for (let j = 0; j < 3; j++) {
      try { await local(host); return 'ready'; } catch { await sleep(2000); }
    }
    return 'blocked';
  }
  return 'unknown';
}
