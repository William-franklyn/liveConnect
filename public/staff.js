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
// A third kind, an escalation invite, lets someone without an account join once.
const hash = new URLSearchParams(location.hash.slice(1));
const fromLink = hash.get('key') ? { staffKey: hash.get('key') } : hash.get('invite') ? { invite: hash.get('invite') } : null;
if (fromLink) {
  sessionStorage.setItem('login', JSON.stringify(fromLink));
  history.replaceState(null, '', location.pathname);
}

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

let invited = false; // this page was opened from an escalation link

function signIn(login) {
  invited = !!login.invite;
  sessionStorage.setItem('login', JSON.stringify(login));
  $('signin').hidden = true;
  link = connect(login, {
    onRelink: () => call.relinked(),
    onLink: (up) => ($('link-lost').hidden = up),
    onDenied: (code) => {
      if (invited) return showJoin({ state: code === 4001 ? 'elsewhere' : 'over' });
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
      if (m.type === 'invite') return showJoin(m, login);
      if (m.type === 'toast') return toast(m.text);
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
  if (me.byLink && !session) return showJoin({ state: 'finished' });
  $('join').hidden = true;
  $('board').hidden = !!me.byLink;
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
    $('request-handover').textContent = me.byLink && session.handover ? `Note from ${session.handover.from}: ${session.handover.note}` : '';
    call.setPeer(brand, session.customer, session.customerOnline);
    if (sessionId && sessionId !== session.id) call.stop();
    call.start(s.iceServers);
    sessionId = session.id;
    drawEscalation();
  } else if (sessionId) {
    call.stop();
    $('end-dialog').close();
    $('esc-dialog').close();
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

// ---------------- escalation: asking other people for help ----------------
const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
let escWas = null;

function drawEscalation() {
  const { helpers, session } = state;
  if (!session) return;
  const esc = session.escalation;
  $('btn-escalate').hidden = !helpers || (!helpers.people.length && !helpers.slack);
  $('esc-bar').hidden = !esc;
  if (esc) {
    const waited = clock(esc.waitedMs + Date.now() - receivedAt);
    const ready = esc.state === 'ready';
    $('esc-bar').dataset.ready = ready;
    $('esc-text').textContent = ready ? `${esc.helper} is ready to help` : `Looking for someone ${waited}`;
    $('esc-go').hidden = !ready;
    $('esc-go').textContent = 'Hand over';
    $('esc-title').textContent = ready ? `${esc.helper} is ready` : `Waiting for an answer, ${waited}`;
    $('esc-sent-note').textContent = esc.note;
    if (ready && escWas !== 'ready') alertStaff('Someone is ready to help');
  }
  // Swap the form for the live list as soon as the question is sent.
  if (!!esc !== !!escWas) {
    $('esc-form').hidden = !!esc;
    $('esc-status').hidden = !esc;
    if (!esc) $('esc-dialog').close();
  }
  escWas = esc?.state ?? null;
  if (esc) drawInvites(esc.invites);
}
setInterval(() => { if (state?.session?.escalation) drawEscalation(); }, 1000);

let drawn = '';
function drawInvites(invites) {
  const now = JSON.stringify(invites);
  if (now === drawn) return; // nothing changed, so do not rebuild a button under a finger
  drawn = now;
  const HOW = { sending: 'Sending', sent: 'Sent', failed: 'Could not send. Copy the link instead', copy: 'Not emailed, copy the link' };
  $('esc-list').replaceChildren(...invites.map((i) => {
    const li = el('li');
    const who = el('div');
    who.append(el('strong', i.name), el('span', [i.label, HOW[i.delivery]].filter(Boolean).join(': ')));
    li.append(who);
    if (i.link) {
      const copy = el('button', 'Copy link');
      copy.type = 'button';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(i.link); copy.textContent = 'Copied'; } catch { prompt('Copy this link', i.link); }
      };
      li.append(copy);
    }
    return li;
  }));
}

$('btn-escalate').onclick = () => {
  if (!state.session.escalation) {
    const { people, slack } = state.helpers;
    const row = (value, name, label) => {
      const l = el('label');
      const box = Object.assign(el('input'), { type: 'checkbox', value, checked: true });
      const text = el('span', name);
      text.append(el('small', label));
      l.append(box, text);
      return l;
    };
    $('esc-people').replaceChildren(...people.map((p, i) => row(i, p.name, p.label)), ...(slack ? [row('slack', 'Slack channel', 'Anyone there can join')] : []));
    $('esc-note').value = '';
    $('esc-error').textContent = '';
    $('esc-form').hidden = false;
    $('esc-status').hidden = true;
  }
  $('esc-dialog').showModal();
};
$('esc-more').onclick = () => $('esc-dialog').showModal();
$('esc-send').onclick = () => {
  const picked = [...document.querySelectorAll('#esc-people input:checked')].map((b) => b.value);
  const note = $('esc-note').value.trim();
  $('esc-error').textContent = !note ? 'Write a short note, so they know what it is about.' : !picked.length ? 'Choose at least one person.' : '';
  if (note && picked.length) link.send({ type: 'escalate', note, to: picked.filter((p) => p !== 'slack').map(Number), slack: picked.includes('slack') });
};
$('esc-cancel').onclick = () => link.send({ type: 'escalate_cancel' });
$('esc-go').onclick = () => link.send({ type: 'hand_over' });

function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  setTimeout(() => ($('toast').hidden = true), 6000);
}

// ---------------- the page behind an escalation link ----------------
function showJoin(m, login) {
  if (m.state === 'yours') { // the customer was just handed to me: come back in as the helper
    link.close();
    return signIn(login);
  }
  const live = m.state === 'open' || m.state === 'ready';
  const [title, text] = {
    open: [`${m.from} needs your help`, `They are in a call with a customer. Topic: ${m.category}.`],
    ready: ['You are next', `${m.from} will bring you into the call in a moment. The customer cannot see or hear you yet.`],
    taken: ['Someone is already helping', 'Thank you for answering. You can close this page.'],
    over: ['This is no longer needed', 'The call has ended or the link has expired. You can close this page.'],
    elsewhere: ['Open in another tab', 'This invitation is open in another tab.'],
    finished: ['All done', 'The session has ended. Thank you for helping. You can close this page.'],
  }[m.state];
  call.stop();
  $('call').hidden = $('board').hidden = $('signin').hidden = true;
  $('page').hidden = $('join').hidden = false;
  $('join-brand').textContent = m.brand || brand;
  $('join-title').textContent = title;
  $('join-text').textContent = text;
  $('join-note').hidden = !live;
  $('join-note').textContent = m.note || '';
  $('join-form').hidden = m.state !== 'open';
  $('join-name-label').hidden = !m.needsName;
  $('join-name').required = !!m.needsName;
  $('join-leave').hidden = m.state !== 'ready';
  $('join-chat').hidden = m.state !== 'ready' || !m.chat.length;
  if (m.state === 'ready') $('join-chat').replaceChildren(el('h2', 'The chat so far'), ...m.chat.map((c) => {
    const p = el('p', c.text);
    p.prepend(el('b', c.name || 'Customer'));
    return p;
  }));
  if (!live) sessionStorage.removeItem('login');
  document.title = title;
}
// Joining always takes a press. Mail programs open links by themselves to scan
// them, and that must not use up the invitation.
$('join-form').onsubmit = (e) => { e.preventDefault(); audio ??= new AudioContext(); link.send({ type: 'join', name: $('join-name').value }); };
$('join-leave').onclick = () => link.send({ type: 'leave' });

const saved = JSON.parse(sessionStorage.getItem('login') || 'null');
if (saved) signIn(saved);
else if (location.pathname === '/join') showJoin({ state: 'over' });
else $('signin').hidden = false;
