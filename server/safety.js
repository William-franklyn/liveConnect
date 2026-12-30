// safety.js
// Small protections shared by the rest of the server.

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

// The visitor's address. Cloudflare's header is only trusted when the
// connection comes from this machine, which is where the tunnel program runs.
// Otherwise anyone could type a fake header and dodge the limits.
export function clientIp(req) {
  const addr = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const cf = req.headers['cf-connecting-ip'];
  return cf && (addr === '127.0.0.1' || addr === '::1') ? String(cf).trim() : addr;
}
