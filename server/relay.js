// relay.js
// Voice and video normally go straight from browser to browser. Some networks,
// often mobile ones or ones in another country, refuse that. Then the call
// needs a relay (TURN): a server both sides can reach, which passes the
// encrypted sound and picture on without being able to read them.
//
// Two ways to set one up in .env:
//   CLOUDFLARE_TURN_ID and CLOUDFLARE_TURN_TOKEN : passwords are made for us and renewed
//   TURN_URL, TURN_USERNAME and TURN_CREDENTIAL  : any relay with a fixed password

const API = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const LASTS = 24 * 3600; // seconds a password works
const HOUR = 3_600_000;

// Changes the list it is given, so everyone who holds the list sees the new password.
export async function startRelay(list, env = process.env, { ask = fetch, log = console.error } = {}) {
  if (env.TURN_URL) {
    list.push({ urls: env.TURN_URL.split(',').map((u) => u.trim()), username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' });
    return 'on';
  }
  const { CLOUDFLARE_TURN_ID: id, CLOUDFLARE_TURN_TOKEN: token } = env;
  if (!id || !token) return 'off';
  const direct = [...list];
  const renew = async () => {
    let next = 12 * HOUR; // long before the old password stops working
    try {
      const res = await ask(`${API}/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: LASTS }), signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
      const relays = [(await res.json()).iceServers].flat().filter((s) => s?.username)
        // Browsers refuse port 53, and waiting for it slows the call down.
        .map((s) => ({ ...s, urls: [s.urls].flat().filter((u) => !/:53(\?|$)/.test(u)) }));
      if (!relays.length) throw new Error('Cloudflare sent no relay');
      list.splice(0, list.length, ...direct, ...relays);
      return 'on';
    } catch (err) {
      log(`  Relay: ${err.message}. Trying again in a minute. Check CLOUDFLARE_TURN_ID and CLOUDFLARE_TURN_TOKEN in .env.`);
      next = 60_000;
      return 'failing';
    } finally {
      setTimeout(renew, next).unref();
    }
  };
  return renew();
}
