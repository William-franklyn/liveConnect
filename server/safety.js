// safety.js
// Small protections shared by the rest of the server.

import net from 'node:net';

// Hides anything that looks like a payment card number. Card numbers are 13 to
// 19 digits and pass the Luhn checksum, so most long references are left alone.
export function maskCards(text) {
  return text.replace(/\d(?:[ -]?\d){12,18}/g, (match) => {
    let sum = 0;
    [...match.replace(/\D/g, '')].reverse().forEach((c, i) => {
      let d = Number(c);
      if (i % 2) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
      sum += d;
    });
    return sum % 10 === 0 ? '[card number removed]' : match;
  });
}

// Sliding-window limit: at most `max` hits per `windowMs` for each key.
export class RateLimit {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.hits = new Map();
  }
  allow(key, now = Date.now()) {
    if (this.hits.size > 5000) for (const [k, t] of this.hits) if (now - t.at(-1) > this.windowMs) this.hits.delete(k);
    const recent = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.max) return false;
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

// DEMO ONLY. Everyone can read this number in the code, so it is not a secret.
// Replace it with real accounts before a real business uses liveConnect.
export const ADMIN_PIN = '0000';

const RELAY = ['cf-connecting-ip', 'tailscale-funnel-request', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'via'];

// Is this visitor on the laptop itself or its Wi-Fi?
export function isLocal(req) {
  // Visitors from a public address can never use the PIN. A public address always
  // has a name and passes through a relay that adds one of these headers. The
  // laptop and its Wi-Fi use "localhost" or a plain IP number, and no relay.
  if (RELAY.some((h) => req.headers[h])) return false;
  const name = String(req.headers.host || '').replace(/:\d+$/, '');
  return name === 'localhost' || net.isIP(name.replace(/^\[|\]$/g, '')) > 0;
}

// Is this someone sitting at the laptop itself? Conversations are private, and
// everyone on a hotel's Wi-Fi could guess a demo PIN.
export const isThisMachine = (req) => isLocal(req) && /^(::1|(::ffff:)?127\.)/.test(req.socket.remoteAddress || '');

// Did our own page send this? Stops another website, open in the same browser,
// from quietly using somebody's sign-in.
export function sameOrigin(req) {
  const { origin, host } = req.headers;
  return !origin || origin.replace(/^https?:\/\//, '') === host;
}
// May a password travel this way? Plain http over the Wi-Fi can be read by others.
export const isPrivate = (req) => !!req.socket.encrypted || isThisMachine(req) || RELAY.some((h) => req.headers[h]);

export const cookie = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([\\w-]{20,60})(?:;|$)`).exec(req.headers.cookie || '')?.[1];

// Is this a correct admin PIN from someone allowed to use it?
export function pinOk(req, pin) {
  if (!isLocal(req)) return false;
  return sameOrigin(req) && pin === ADMIN_PIN;
}

// The visitor's address. The relay's header is only trusted when the
// connection comes from this machine, which is where the tunnel program runs.
// Otherwise anyone could type a fake header and dodge the limits.
export function clientIp(req) {
  const addr = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const cf = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').at(-1);
  return cf && (addr === '127.0.0.1' || addr === '::1') ? String(cf).trim() : addr;
}
