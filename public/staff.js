// staff.js : the dashboard for front desk and backup staff.
import { Call, connect, initials } from '/call.js';

const $ = (id) => document.getElementById(id);
let link = null;
let state = null;
let sessionId = null;
let known = new Set(); // offers we already alerted about
let receivedAt = 0;
let customerUrl = '';
let brand = '';
const call = new Call({ isStaff: true, send: (m) => link?.send(m) });
$('panel-extra').append($('request')); // the request sits above the chat during a call

// Two ways in. On the laptop: the admin PIN, then choose who you are. From
// outside: a private link whose key comes after the #, a part browsers never
// send to a server. We store it for this tab and wipe it from the address bar.
const fromLink = new URLSearchParams(location.hash.slice(1)).get('key');
if (fromLink) {
  sessionStorage.setItem('login', JSON.stringify({ staffKey: fromLink }));
  history.replaceState(null, '', location.pathname);
}
const saved = JSON.parse(sessionStorage.getItem('login') || 'null');
if (saved) signIn(saved);
else $('signin').hidden = false;

$('signin-form').onsubmit = async (e) => {
  e.preventDefault();
  const pin = $('pin').value.trim();
  try {
    const res = await fetch('/api/admin', { method: 'POST', body: JSON.stringify({ pin }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    $('signin-title').textContent = 'Who are you today?';
    $('signin-text').textContent = '';
    $('signin-form').hidden = true;
    $('who').hidden = false;
    $('who').replaceChildren(...body.staff.map((s) => {
      const b = el('button');
      b.append(el('b', initials(s.name)), el('span', s.name), el('small', s.step));
      b.onclick = () => signIn({ pin, staffId: s.id });
      return b;
    }));
  } catch (err) {
    $('pin').value = '';
    $('signin-text').textContent = err instanceof TypeError ? 'Could not reach the server.' : err.message;
  }
};
$('pin').oninput = () => { if ($('pin').value.length === 4) $('signin-form').requestSubmit(); };
$('switch').onclick = () => { sessionStorage.removeItem('login'); location.reload(); };

function signIn(login) {
  sessionStorage.setItem('login', JSON.stringify(login));
  $('signin').hidden = true;
  link = connect(login, {
    onRelink: () => call.relinked(),
    onLink: (up) => ($('link-lost').hidden = up),
    onDenied: (code) => {
      call.stop();
      $('call').hidden = true;
      $('page').hidden = false;
      $('board').hidden = true;
      $('signin').hidden = false;
      $('signin-text').textContent = code === 4001 ? 'Your dashboard was opened in another tab.' : 'That sign-in was not accepted.';
      $('signin-title').textContent = 'Staff sign in';
      $('signin-form').hidden = false;
      $('who').hidden = true;
      sessionStorage.removeItem('login');
    },
    onMessage: (m) => {
      if (m.type === 'state') return update(m);
      if (m.type === 'notice' && !sessionId) $('my-state').textContent = m.text;
      else call.handle(m);
    },
  });
}

// With --online the public address arrives a few seconds after the start, and it
// changes on every restart, so keep checking and redraw the QR when it does.
async function loadInvite() {
  try {
    const { customerUrl: url, name } = await (await fetch('/api/config')).json();
    $('org').textContent = brand = name;
    if ($('brand')) $('brand').textContent = name; // in case a call opened before this arrived
    if (url === customerUrl) return;
    customerUrl = url;
    $('qr').src = `/qr.svg?${Date.now()}`;
    $('invite-link').href = url;
    $('invite').hidden = !url;
  } catch {}
}
loadInvite();
setInterval(loadInvite, 5000);

function update(s) {
  state = s;
  receivedAt = Date.now();
  const { me, session } = s;
  $('board').hidden = false;
  $('me').textContent = me.name;
  const on = me.status === 'available';
  const ready = on && (!me.mustAgree || me.optedIn);
  $('me-initials').textContent = initials(me.name);
  $('me-role').textContent = me.step;
  $('presence').dataset.ready = ready;
  $('my-title').textContent = ready ? 'You are available' : on ? 'One more step' : 'You are away';
  $('my-state').textContent = ready ? (me.isLast ? 'You are the last step. A request only reaches you when nobody before you took it.' : 'New requests ring here.') : on ? 'Agree to be on call to receive requests.' : 'Switch on to receive requests.';
  $('toggle-status').setAttribute('aria-checked', on);
  $('opt-in').hidden = !me.mustAgree;
  $('toggle-opt-in').textContent = me.optedIn ? 'Stop being on call' : 'I agree, add me';
  $('toggle-opt-in').className = me.optedIn ? '' : 'primary';
  $('count').textContent = s.offers.length || '';
  drawOffers();
  const fresh = s.offers.filter((o) => !known.has(o.id));
  known = new Set(s.offers.map((o) => o.id));
  if (fresh.length) alertStaff(fresh[0].category);
  document.title = s.offers.length ? `(${s.offers.length}) Someone needs help` : 'Staff dashboard';

  $('request').hidden = $('call').hidden = !session;
  $('page').hidden = !!session;
  if (session) {
    $('request-what').textContent = session.category;
    $('request-text').textContent = session.description || 'No description given.';
    $('request-ref').textContent = session.bookingRef ? `Reference ${session.bookingRef}. Not verified, so check it before sharing private details.` : 'No reference given. Identity not verified.';
    $('request-trail').textContent = trailText(session.trail);
    call.setPeer(brand, session.customer, session.customerOnline);
    if (sessionId && sessionId !== session.id) call.stop();
    call.start(s.iceServers);
    sessionId = session.id;
  } else if (sessionId) {
    call.stop();
    $('end-dialog').close();
    sessionId = null;
  }
}

// "Front desk: no answer. Concierge: busy." Fair to the team: a busy person and
// an empty chair are not the same thing.
const WHY = { no_answer: 'no answer', busy: 'busy', declined: 'declined', offline: 'not available' };
const trailText = (trail) => trail.map((t) => `${t.name}: ${WHY[t.missed]}.`).join(' ');

function drawOffers() {
  if (!state) return;
  const box = $('offers');
  if (!state.offers.length) return box.replaceChildren(el('p', state.me.status === 'available' ? 'No one is waiting. Keep this page open and you will hear a sound when someone needs help.' : 'Requests will not reach you while you are away.', 'empty'));
  // Keep existing cards so a button never disappears under someone's finger.
  const cards = new Map([...box.querySelectorAll('.offer')].map((c) => [c.dataset.id, c]));
  box.replaceChildren(...state.offers.map((o) => {
    let card = cards.get(o.id);
    if (!card) {
      card = el('div', '', 'offer');
      card.dataset.id = o.id;
      const accept = el('button', 'Accept', 'primary');
      accept.onclick = () => link.send({ type: 'accept', id: o.id });
      const decline = el('button', 'Decline');
      decline.onclick = () => link.send({ type: 'decline', id: o.id });
      const info = el('div');
      info.append(el('strong', o.category), el('span', '', 'waited'), el('span', '', 'trail'));
      card.append(info, accept, decline);
    }
    const secs = Math.round((o.waitedMs + Date.now() - receivedAt) / 1000);
    card.querySelector('.waited').textContent = `Waiting ${secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${secs % 60} s`}`;
    card.querySelector('.trail').textContent = trailText(o.trail);
    return card;
  }));
}
setInterval(() => { if (state?.offers.length) drawOffers(); }, 1000);

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}

let audio;
function alertStaff(category) {
  if (audio) {
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.setValueAtTime(0.15, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.7);
    osc.frequency.value = 740;
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.7);
  }
  // Only the category: notifications can show on a locked screen.
  try {
    if (document.hidden && Notification.permission === 'granted') new Notification('Someone needs help', { body: category, tag: 'request' });
  } catch {} // some phones do not allow this
}

$('toggle-status').onclick = () => {
  audio ??= new AudioContext(); // browsers only allow sound after a click
  if (window.Notification?.permission === 'default') Notification.requestPermission();
  link.send({ type: 'status', status: state.me.status === 'available' ? 'away' : 'available' });
};
$('toggle-opt-in').onclick = () => link.send({ type: 'opt_in', yes: !state.me.optedIn });
$('end-yes').onclick = () => link.send({ type: 'end', resolved: true });
$('end-no').onclick = () => link.send({ type: 'end', resolved: false });
$('btn-end').onclick = () => $('end-dialog').showModal();
$('copy-link').onclick = async () => {
  try {
    await navigator.clipboard.writeText(customerUrl);
    $('copy-link').textContent = 'Copied';
  } catch {
    $('copy-link').textContent = 'Could not copy';
  }
  setTimeout(() => ($('copy-link').textContent = 'Copy link'), 2000);
};
