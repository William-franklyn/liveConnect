// staff.js : the dashboard for front desk and backup staff.
import { currentLanguage, ready, setLanguage, t } from '/i18n.js';
import { COMPLETE, LANGUAGES, fillLanguages, language } from '/languages.js';
import { canSummarize, summarize } from '/summary.js';
import { Call, connect, initials, readJson } from '/call.js';

const $ = (id) => document.getElementById(id);
let link = null;
let state = null;
let sessionId = null;
let known = new Set(); // offers we already alerted about
let receivedAt = 0;
let customerUrl = '';
let appUrl = ''; // only known when liveConnect has a public address
let pushKey = '';
let note = ''; // what the server says about the public link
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

// With real accounts everyone signs in with their own email and password. The
// browser keeps a cookie that scripts cannot read. Without them: the demo PIN.
let account = { managed: false, me: null };
async function ask(path, body = {}) {
  const res = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
  const answer = await readJson(res);
  if (!res.ok) throw new Error(answer.error);
  return answer;
}
function showLogin(quiet = true) {
  $('signin').hidden = false;
  $('login-form').hidden = false;
  $('forgot').hidden = !account.email;
  $('signin-form').hidden = true;
  if (quiet) $('signin-text').textContent = '';
}
$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await ask('/api/login', { email: $('login-email').value, password: $('login-password').value });
    location.reload();
  } catch (err) {
    $('login-password').value = '';
    problem(err);
  }
};
$('forgot').onclick = async () => {
  if (!$('login-email').reportValidity()) return;
  try {
    await ask('/api/forgot', { email: $('login-email').value });
    $('signin-text').textContent = 'If that address has an account, a link is on its way to it.';
  } catch (err) { problem(err); }
};
async function signOut() {
  if (!confirm(t('Sign out?'))) return;
  await ask('/api/logout').catch(() => {});
  location.reload();
}

let pin = '';
let team = [];
let companyChosen = false;
async function admin(extra) {
  const res = await fetch('/api/admin', { method: 'POST', body: JSON.stringify({ pin, ...extra }) });
  const body = await readJson(res);
  if (!res.ok) throw new Error(body.error);
  team = body.staff;
  companyChosen = !!body.company.language;
  drawTeam();
  drawPeople();
  sessionStorage.setItem('pin', pin); // so the activity page does not ask again
  return body;
}
const problem = (err) => ($('signin-text').textContent = err instanceof TypeError ? 'Could not reach the server.' : err.message);

$('signin-form').onsubmit = async (e) => {
  e.preventDefault();
  pin = $('pin').value.trim();
  try {
    const { steps, company, email } = await admin();
    const options = () => steps.map((name, i) => Object.assign(el('option', name), { value: i }));
    $('new-step').replaceChildren(...options());
    $('person-step').replaceChildren(Object.assign(el('option', 'Only when a colleague asks'), { value: ON_ASK }), ...options());
    emailWorks = email;
    $('signin-form').hidden = true;
    $('company-guests').checked = company.guests === 'auto';
    company.language ? showTeam() : showSetup(); // the very first time: which language is this company?
  } catch (err) {
    $('pin').value = '';
    problem(err);
  }
};

const MENU = ['who', 'new-form', 'to-activity', 'to-insights', 'to-manage', 'to-setup', 'to-people'];
function showTeam() {
  $('signin-title').textContent = 'Who are you today?';
  $('signin-text').textContent = '';
  $('setup').hidden = $('people').hidden = true;
  MENU.forEach((id) => ($(id).hidden = false));
}
// The language of the company. Everything speaks it from then on: these pages,
// the customer page, phone alerts, emails and the button on the website.
function showSetup() {
  $('signin-title').textContent = 'Which language does your company work in?';
  $('signin-text').textContent = 'Everything will be in this language, for your team and your customers.';
  MENU.forEach((id) => ($(id).hidden = true));
  $('setup').hidden = false;
  fillLanguages($('company-language'), COMPLETE.includes(currentLanguage()) ? currentLanguage() : 'en', LANGUAGES.filter((l) => COMPLETE.includes(l.code)));
}
$('to-setup').onclick = showSetup;
$('company-language').onchange = () => setLanguage($('company-language').value, false); // see it before you save it
$('setup').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const first = !companyChosen;
    await admin({ company: { language: $('company-language').value, guests: $('company-guests').checked ? 'auto' : 'company' } });
    setLanguage($('company-language').value, false);
    first ? showPeople() : showTeam(); // a new company continues with its people
  } catch (err) { problem(err); }
};

// Everyone in the company, once: name, role, and when their phone should ring.
// This is the same list that appears after pressing Escalate in a call.
const ON_ASK = 999;
let emailWorks = false;
let editing = null; // the person being changed, or null for a new one
function showPeople() {
  $('signin-title').textContent = 'Who works with you?';
  $('signin-text').textContent = emailWorks ? 'Add everyone once. In a call you can pick any of them and their phone rings. Whoever cannot be rung gets an email.' : 'Add everyone once. In a call you can pick any of them and their phone rings.';
  MENU.forEach((id) => ($(id).hidden = true));
  $('setup').hidden = true;
  $('people').hidden = false;
  editPerson(null);
}
$('to-people').onclick = showPeople;
$('people-done').onclick = showTeam;
$('person-stop').onclick = () => editPerson(null);
function editPerson(p) {
  editing = p;
  $('person-name').value = p?.name || '';
  $('person-role').value = p?.role || '';
  $('person-email').value = p?.email || '';
  $('person-step').value = p ? p.stepNumber : ON_ASK;
  $('person-name').disabled = $('person-step').disabled = !!p && !p.added; // these come from the settings file
  $('person-save').textContent = p ? 'Save' : 'Add person';
  $('person-stop').hidden = !p;
  $(p ? 'person-role' : 'person-name').focus();
}
function drawPeople() {
  $('people-list').replaceChildren(...team.map((s) => {
    const row = el('div');
    const b = el('button');
    b.type = 'button';
    const name = el('strong', s.name);
    name.translate = false;
    const words = el('span');
    words.append(name, el('small', s.role || s.step));
    b.append(el('b', initials(s.name)), words);
    b.setAttribute('aria-label', `Change ${s.name}`);
    b.onclick = () => editPerson(s);
    row.append(b);
    if (s.added) row.append(removeButton(s));
    return row;
  }));
}
$('people').onsubmit = async (e) => {
  e.preventDefault();
  const person = { name: $('person-name').value, role: $('person-role').value, email: $('person-email').value.trim(), step: Number($('person-step').value) };
  try {
    await admin(editing ? { edit: { ...person, id: editing.id } } : { add: person });
    showPeople();
    if (!editing) $('people-list').lastElementChild?.scrollIntoView({ block: 'nearest' });
  } catch (err) { problem(err); }
};
function removeButton(s) {
  const x = el('button', 'Remove', 'remove');
  x.type = 'button';
  x.setAttribute('aria-label', `Remove ${s.name}`);
  x.onclick = () => { if (confirm(t(`Remove ${s.name} from the list?`))) admin({ remove: s.id }).catch(problem); };
  return x;
}

// Typing narrows the list below. A name that is not there yet can be added.
function drawTeam() {
  const typed = $('new-name').value.trim().toLowerCase();
  const found = team.filter((s) => s.name.toLowerCase().includes(typed));
  const known = team.some((s) => s.name.toLowerCase() === typed);
  $('new-more').hidden = !typed || known;
  $('new-add').textContent = `Add ${$('new-name').value.trim()} and sign in`;
  $('who').replaceChildren(...found.map((s) => {
    const row = el('div');
    const b = el('button');
    b.append(el('b', initials(s.name)), el('span', s.name), el('small', s.role || s.step));
    b.onclick = () => signIn({ pin, staffId: s.id });
    row.append(b);
    if (s.added) row.append(removeButton(s));
    return row;
  }));
}
$('new-name').oninput = drawTeam;
$('new-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const { id } = await admin({ add: { name: $('new-name').value, step: Number($('new-step').value) } });
    signIn({ pin, staffId: id });
  } catch (err) { problem(err); }
};
$('pin').oninput = () => { if ($('pin').value.length === 4) $('signin-form').requestSubmit(); };
$('switch').onclick = () => {
  if (!isApp && account.managed && !invited) return signOut();
  if (isApp && !confirm(t('Disconnect this phone? It will stop receiving alerts.'))) return;
  if (isApp) { link.send({ type: 'phone_remove' }); localStorage.removeItem('phone'); }
  sessionStorage.removeItem('login');
  setTimeout(() => location.reload(), 150); // let the message above leave first
};

const isApp = location.pathname === '/app'; // the staff app on a phone
let invited = false; // this page was opened from an escalation link

function signIn(login) {
  invited = !!login.invite;
  if (!isApp) sessionStorage.setItem('login', JSON.stringify(login));
  $('signin').hidden = true;
  link = connect(login, {
    onRelink: () => call.relinked(),
    onLink: (up) => ($('link-lost').hidden = up),
    onDenied: (code) => {
      if (invited) return showJoin({ state: code === 4001 ? 'elsewhere' : 'over' });
      call.stop();
      $('call').hidden = true;
      if (isApp) return appDenied(code);
      $('page').hidden = false;
      $('board').hidden = true;
      $('signin').hidden = false;
      $('signin-text').textContent = code === 4001 ? 'Your dashboard was opened on another screen.' : 'That sign-in was not accepted.';
      $('signin-title').textContent = 'Staff sign in';
      if (account.managed) { showLogin(false); if (code !== 4001) $('signin-text').textContent = 'You are signed out.'; } else $('signin-form').hidden = false;
      MENU.forEach((id) => ($(id).hidden = true));
      sessionStorage.removeItem('login');
    },
    onMessage: (m) => {
      if (m.type === 'state') return update(m);
      if (m.type === 'invite') return showJoin(m, login);
      if (m.type === 'phone_code') return showCode(m.code);
      if (m.type === 'toast') { if (m.loud) ding(); return toast(m.text); }
      if (m.type === 'notice' && !sessionId) $('my-state').textContent = m.text;
      else call.handle(m);
    },
  });
}

// With --online the public address arrives a few seconds after the start, and it
// changes on every restart, so keep checking and redraw the QR when it does.
let version;
async function loadInvite() {
  try {
    const { customerUrl: url, name, appUrl: app, pushKey: key, linkNote, version: now } = await (await fetch('/api/config')).json();
    // liveConnect was updated while this page stayed open: load the new page, but
    // never in the middle of a call. Without this an old page misses new things.
    version ??= now;
    if (now !== version && state && !state.session && !state.helping) return location.reload();
    $('org').textContent = brand = name;
    if ($('brand')) $('brand').textContent = name; // in case a call opened before this arrived
    pushKey = key;
    if (note !== linkNote) { note = linkNote; if (state) drawPhone(); }
    $('invite-text').textContent = linkNote || 'Customers scan this to ask for help.';
    if (app !== appUrl) { appUrl = app; $('phone-qr').src = `/qr-app.svg?${Date.now()}`; if (state) drawPhone(); }
    if (url === customerUrl) return;
    customerUrl = url;
    $('qr').src = `/qr.svg?${Date.now()}`;
    $('invite-link').href = url;
    $('invite').hidden = !url || isApp;
  } catch {}
}
loadInvite();
setInterval(loadInvite, 5000);

let wasHelping = false;
function update(s) {
  state = s;
  receivedAt = Date.now();
  const { me, session } = s;
  if (me.byLink && !session) return showJoin({ state: 'finished' });
  // I said yes to a colleague: wait until they bring me into their call.
  if (s.helping) { wasHelping = true; return showJoin({ state: 'ready', ...s.helping }); }
  if (wasHelping && !session) toast('This is no longer needed');
  wasHelping = false;
  $('join').hidden = $('signin').hidden = true;
  drawPhone();
  $('board').hidden = !!me.byLink;
  $('me').textContent = me.name;
  const on = me.status === 'available';
  const ready = on && (!me.mustAgree || me.optedIn);
  $('me-initials').textContent = initials(me.name);
  $('me-role').textContent = me.step;
  $('presence').dataset.ready = ready;
  $('my-title').textContent = ready ? 'You are available' : on ? 'One more step' : 'You are away';
  $('my-state').textContent = ready ? (me.onlyAsked ? 'You ring only when a colleague asks for your help.' : me.isLast ? 'You are the last step. A request only reaches you when nobody before you took it.' : me.canRing ? 'New requests ring here and on your phone, even when the app is closed.' : isApp ? 'Alerts are off, so requests only ring while this app is open.' : 'New requests ring here.') : on ? 'Agree to be on call to receive requests.' : 'Switch on to receive requests.';
  $('toggle-status').setAttribute('aria-checked', on);
  drawFace(me);
  $('opt-in').hidden = !me.mustAgree;
  $('toggle-opt-in').textContent = me.optedIn ? 'Stop being on call' : 'I agree, add me';
  $('toggle-opt-in').className = me.optedIn ? '' : 'primary';
  clearAlerts();
  const ringing = [...s.asks, ...s.offers];
  $('count').textContent = ringing.length || '';
  drawOffers();
  const fresh = ringing.filter((o) => !known.has(o.id));
  known = new Set(ringing.map((o) => o.id));
  if (fresh.length) alertStaff(fresh[0].category);
  document.title = ringing.length ? `(${ringing.length}) Someone needs help` : 'Staff dashboard';

  $('request').hidden = $('call').hidden = !session;
  $('page').hidden = !!session;
  if (session) {
    $('request-what').textContent = session.category;
    drawDescription(session.description);
    $('request-ref').textContent = session.bookingRef ? `Reference ${session.bookingRef}. Not verified, so check it before sharing private details.` : 'No reference given. Identity not verified.';
    drawTrail($('request-trail'), session.trail);
    $('request-handover').textContent = session.handover ? `Note from ${session.handover.from}: ${session.handover.note}` : '';
    call.setPeer(brand, session.customer, session.customerOnline);
    if (sessionId && sessionId !== session.id) call.stop();
    call.start(s.iceServers);
    call.setLanguages(s.languages);
    $('btn-block').hidden = !!me.byLink;
    call.setCaptions(s.captions);
    sessionId = session.id;
    drawEscalation();
  } else if (sessionId) {
    call.stop();
    $('end-dialog').close();
    $('block-dialog').close();
    $('esc-dialog').close();
    sessionId = null;
    if (s.line.length) alertStaff('Next in your line'); // the call is over, someone is waiting for you
  }
}

// "Front desk: no answer. Concierge: busy." Fair to the team: a busy person and
// an empty chair are not the same thing.
const WHY = { no_answer: 'no answer', busy: 'busy', declined: 'declined', offline: 'not available' };
// What the customer wrote, translated for me when that works here.
let described = null;
function drawDescription(text) {
  if (described === text) return;
  described = text;
  $('request-text').translate = !text;
  $('request-text').textContent = text || 'No description given.';
}
call.onInterpreter = async (toMine) => {
  if (!described) return;
  const text = described;
  const mine = await toMine(text).catch(() => null);
  if (mine && described === text) $('request-text').replaceChildren(mine, el('small', text));
};
// ---------------- my photo on the company's website ----------------
// Only after someone chooses it themselves, and only while they are available.
let faceShown;
function drawFace(me) {
  $('face').hidden = !!me.byLink;
  if (faceShown === me.photo) return;
  faceShown = me.photo;
  $('face').replaceChildren(me.photo ? Object.assign(new Image(), { src: me.photo, alt: '' }) : el('span', '+'));
  $('face-remove').hidden = !me.photo;
  $('face-text').textContent = me.photo ? 'Your photo is on the website whenever you are available.' : "When you are available, visitors of your company's website see your photo and your first name. Only add it if you are happy with that.";
}
$('face').onclick = () => $('face-dialog').showModal();
$('face-choose').onclick = () => $('face-file').click();
$('face-remove').onclick = () => { link.send({ type: 'photo', jpeg: null }); $('face-dialog').close(); };
$('face-file').onchange = async () => {
  const file = $('face-file').files[0];
  $('face-file').value = '';
  if (!file) return;
  try {
    // Cut to a small square here. That also drops the hidden details phones put
    // in photos, such as the place where they were taken.
    const img = await createImageBitmap(file);
    const side = Math.min(img.width, img.height);
    const c = Object.assign(document.createElement('canvas'), { width: 192, height: 192 });
    c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 3, side, side, 0, 0, 192, 192);
    link.send({ type: 'photo', jpeg: c.toDataURL('image/jpeg', 0.82).split(',')[1] });
    $('face-dialog').close();
  } catch { toast('That photo could not be used. Try another one.'); }
};
// Separate pieces, so each one can be translated on its own.
const drawTrail = (box, trail = []) => {
  const words = trail.map((s) => `${s.name}: ${WHY[s.missed]}.`);
  if (box.dataset.is === words.join()) return;
  box.dataset.is = words.join();
  box.replaceChildren(...words.flatMap((w) => [el('span', w), ' ']));
};

const waited = (ms) => {
  const secs = Math.round((ms + Date.now() - receivedAt) / 1000);
  return secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min ${secs % 60} s`;
};
// The conversation so far, for people who were asked for help. It follows the
// newest message unless they are scrolling back to read.
function drawReadable(box, chat) {
  const now = JSON.stringify(chat);
  box.hidden = !chat.length;
  if (box.dataset.is === now) return;
  const atEnd = !box.dataset.is || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.dataset.is = now;
  box.replaceChildren(el('h3', 'The chat so far'), ...chatLines(chat));
  if (atEnd) requestAnimationFrame(() => (box.scrollTop = box.scrollHeight)); // once it is on the page
}
const chatLines = (chat) => chat.map((c) => {
  const p = el('p', c.translation || c.text);
  p.translate = false;
  p.dir = 'auto';
  p.prepend(el('b', c.name || t('Customer')));
  return p;
});
// Keeps existing cards, so a button never disappears under someone's finger.
function drawCards(box, items, buttons) {
  const cards = new Map([...box.querySelectorAll('.offer')].map((c) => [c.dataset.id, c]));
  const list = items.map((o) => {
    let card = cards.get(o.id);
    if (!card) {
      card = el('div', '', 'offer');
      card.dataset.id = o.id;
      const info = el('div');
      info.append(el('strong', o.category), el('span', '', 'waited'), el('span', '', 'trail'));
      card.append(info, ...buttons.map(([text, type, cls]) => {
        const b = el('button', text, cls);
        b.onclick = () => { audio ??= new AudioContext(); link.send({ type, id: o.id }); };
        return b;
      }));
    }
    card.querySelector('.waited').textContent = `Waiting ${waited(o.waitedMs)}`;
    if (!o.topic) drawTrail(card.querySelector('.trail'), o.trail);
    else if (!card.querySelector('.note')) { // a colleague's question: the topic, and their note as they wrote it
      card.querySelector('.trail').textContent = o.topic;
      const text = el('span', o.note, 'note');
      text.translate = false;
      card.firstChild.append(text);
      card.append(el('div', '', 'readable'));
    }
    if (o.topic) drawReadable(card.querySelector('.readable'), o.chat);
    return card;
  });
  // Putting a card back in place would throw away where someone was reading.
  if (list.length !== box.children.length || list.some((c, n) => c !== box.children[n])) box.replaceChildren(...list);
}
function drawOffers() {
  if (!state) return;
  const { asks, offers, line, waiting, me } = state;
  drawCards($('asks'), asks.map((a) => ({ ...a, category: `${a.from} needs your help`, topic: a.category })), [['Join', 'ask_take', 'primary'], ['Decline', 'ask_decline', '']]);
  if (asks.length && !offers.length) $('offers').replaceChildren();
  else if (offers.length) drawCards($('offers'), offers, [['Accept', 'accept', 'primary'], ['Hold for me', 'hold', ''], ['Decline', 'decline', '']]);
  else $('offers').replaceChildren(el('p', me.status === 'available' ? me.canRing ? 'No one is waiting. You can close the app. Your phone will alert you.' : 'No one is waiting. Keep this page open and you will hear a sound when someone needs help.' : 'Requests will not reach you while you are away.', 'empty'));
  // The people I promised to help, oldest first.
  $('line').hidden = !line.length;
  $('line-count').textContent = line.length || '';
  drawCards($('line-list'), line, [['Start', 'accept', 'primary'], ['Put back', 'unhold', '']]);
  drawLater();
  // During a call: one quiet bar instead of ringing.
  if (!state.session) return;
  const next = waiting[0];
  $('line-bar').hidden = !next && !line.length;
  $('line-hold').hidden = !next;
  const parts = [next && `${waiting.length > 1 ? `${waiting.length} waiting. First` : 'Waiting'}: ${next.category}, ${waited(next.waitedMs)}`, line.length && `${line.length} in your line`].filter(Boolean);
  $('line-text').replaceChildren(...parts.flatMap((p, i) => [i ? '. ' : '', el('span', p)]));
}
// ---------------- follow-ups: what I promised customers ----------------
const drafts = new Map(); // what I am typing, so nothing is lost when a card changes
const moment = (at) => new Date(at).toLocaleString(currentLanguage(), { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function drawLater() {
  const list = state.later || [];
  $('later').hidden = !list.length;
  $('later-count').textContent = list.length || '';
  const old = new Map([...$('later-list').children].map((c) => [c.dataset.id, c]));
  const cards = list.map((f) => {
    const late = f.kind === 'call' && f.at < Date.now() - 5 * 60_000;
    const is = JSON.stringify([f, late, state.canEmail]);
    const card = old.get(f.id);
    return card?.dataset.is === is ? card : laterCard(f, late, is);
  });
  if (cards.length !== $('later-list').children.length || cards.some((c, i) => c !== $('later-list').children[i])) $('later-list').replaceChildren(...cards);
}
function laterCard(f, late, is) {
  const card = el('div', '', 'offer later');
  card.dataset.id = f.id;
  card.dataset.is = is;
  const own = (node) => { node.translate = false; return node; };
  const isCall = f.kind === 'call';
  const info = el('div');
  info.append(el('strong', isCall ? `Call: ${moment(f.at)}` : `Send news: ${f.topic}`), el('span', isCall ? f.topic : `Promised ${moment(f.asked)}`));
  if (late) info.append(el('span', 'This time has passed', 'late'));
  if (f.shared) info.append(el('span', 'Nobody has taken this yet'));
  info.append(own(el('span', [f.customer !== 'Customer' && f.customer, f.email].filter(Boolean).join(', '))));
  if (f.about) info.append(own(el('span', f.about)));
  if (f.sent) info.append(el('span', `Invited ${moment(f.sent)}. They will ring here when they open the link.`));
  const note = el('textarea');
  note.maxLength = 500;
  note.rows = 2;
  note.placeholder = isCall ? 'I am ready for your call.' : 'Your Wi-Fi is fixed. Sorry for the trouble.';
  note.setAttribute('aria-label', 'Short note');
  note.value = drafts.get(f.id) || '';
  note.oninput = () => drafts.set(f.id, note.value);
  const buttons = el('div', '', 'actions');
  const add = (text, cls, does) => { const b = el('button', text, cls); b.type = 'button'; b.onclick = () => does(b); buttons.append(b); };
  if (state.canEmail) add(isCall ? 'Call now' : 'Send', 'primary', () => {
    const text = note.value.trim() || (isCall ? t('I am ready for your call.') : '');
    if (!text) { note.focus(); return toast('Write a short note first.'); }
    link.send({ type: 'later_send', id: f.id, note: text });
  });
  add('Copy link', state.canEmail ? '' : 'primary', async (b) => {
    try { await navigator.clipboard.writeText(f.link); b.textContent = 'Copied'; } catch { prompt(t('Copy this link'), f.link); }
  });
  add('Done', '', () => { if (confirm(t('Take this off your list?'))) link.send({ type: 'later_done', id: f.id }); });
  card.append(info, ...(state.canEmail ? [note] : [el('span', 'Email is not set up. Copy the link and write to them yourself.')]), buttons);
  return card;
}
$('line-hold').onclick = () => { if (state.waiting[0]) link.send({ type: 'hold', id: state.waiting[0].id }); };
setInterval(() => { if (state && (state.offers.length || state.asks.length || state.line.length || state.waiting.length)) drawOffers(); }, 1000);
// Keep sounding until someone accepts, just like the phone does.
setInterval(() => { if ((state?.offers.length || state?.asks.length || state?.line.some((l) => l.back)) && !$('board').hidden) ding(); }, 3000);

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}

let audio;
function ding() {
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
}
function alertStaff(category) {
  ding();
  // Only the category: notifications can show on a locked screen.
  try {
    if (document.hidden && Notification.permission === 'granted') new Notification(t('Someone needs help'), { body: t(category), tag: 'request' });
  } catch {} // some phones do not allow this
}

$('toggle-status').onclick = () => {
  audio ??= new AudioContext(); // browsers only allow sound after a click
  if (!isApp && window.Notification?.permission === 'default') Notification.requestPermission();
  // Switching on without alerts makes little sense on a phone, so this one tap
  // does both. Phones only show the permission question right after a tap.
  if (isApp && state.me.status !== 'available' && $('alerts').dataset.on !== 'true') turnOnAlerts();
  if (state.me.status === 'available' && state.line.length && !confirm(t('Your line will go back to everyone. Go away?'))) return;
  link.send({ type: 'status', status: state.me.status === 'available' ? 'away' : 'available' });
};
$('toggle-opt-in').onclick = () => link.send({ type: 'opt_in', yes: !state.me.optedIn });
$('end-yes').onclick = () => link.send({ type: 'end', resolved: true });
$('end-later').onclick = () => link.send({ type: 'end', resolved: false, needsTime: true });
$('end-no').onclick = () => link.send({ type: 'end', resolved: false });
$('block-yes').onclick = () => link.send({ type: 'block', network: $('block-network').checked });
$('btn-end').onclick = () => {
  $('end-dialog').showModal();
};
// Blocking is rare and serious, so it lives in the menu, far from ending a call.
$('btn-block').onclick = () => {
  $('more').open = false;
  $('block-network').checked = false;
  $('block-dialog').showModal();
};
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
  const HOW = { ringing: 'Ringing', declined: 'Declined', sending: 'Sending', sent: 'Sent', failed: 'Could not send. Copy the link instead', copy: 'Not available, copy the link' };
  $('esc-list').replaceChildren(...invites.map((i) => {
    const li = el('li');
    const who = el('div');
    who.append(el('strong', i.name), ...[i.label, HOW[i.delivery]].filter(Boolean).map((x) => el('span', x)));
    li.append(who);
    if (i.link) {
      const copy = el('button', 'Copy link');
      copy.type = 'button';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(i.link); copy.textContent = 'Copied'; } catch { prompt(t('Copy this link'), i.link); }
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
      const box = Object.assign(el('input'), { type: 'checkbox', value });
      const text = el('span', name);
      const more = el('small');
      more.append(...label.flatMap((x, i) => [i ? ', ' : '', el('span', x)]));
      text.append(more);
      l.append(box, text);
      return l;
    };
    $('esc-people').replaceChildren(...people.map((p) => row(p.id, p.name, [p.label, p.now === 'rings' ? 'Can ring now' : p.now === 'busy' ? 'In a call' : p.email ? 'Away, gets an email' : 'Away'])), ...(slack ? [row('slack', 'Slack channel', ['Anyone there can join'])] : []));
    $('esc-note').value = '';
    $('esc-error').textContent = '';
    $('esc-form').hidden = false;
    $('esc-status').hidden = true;
    offerSummary();
  }
  $('esc-dialog').showModal();
};
// The note writes itself from the chat, where this computer can do that.
let writing = null;
async function offerSummary() {
  writing?.abort();
  $('ai').hidden = true;
  const code = currentLanguage();
  const able = call.transcript().length >= 2 ? await canSummarize(code) : 'no';
  if (able === 'no' || !$('esc-dialog').open || $('esc-form').hidden) return;
  $('ai').hidden = false;
  $('ai-go').hidden = able === 'ready';
  $('ai-text').textContent = able === 'ready' ? '' : 'Chrome can write this from the chat. The first time it downloads a large file.';
  if (able === 'ready') writeSummary();
}
async function writeSummary() {
  const mine = (writing = new AbortController());
  const box = $('esc-note');
  const code = currentLanguage();
  $('ai-go').hidden = true;
  $('ai-text').textContent = 'Reading the chat';
  try {
    const { category, description } = state.session;
    const s = await summarize({
      lines: call.transcript(), about: [category, description].filter(Boolean).join('. '), code, languageName: language(code).name,
      signal: AbortSignal.any([mine.signal, AbortSignal.timeout(10 * 60_000)]),
      onProgress: (percent) => { if (writing === mine && percent < 100) $('ai-text').textContent = `Downloading, ${percent}%`; else if (writing === mine) $('ai-text').textContent = 'Reading the chat'; },
    });
    if (writing !== mine || box.value.trim()) return; // they started writing it themselves
    const note = [s.problem && `${t('Problem:')} ${s.problem}`, s.tried && `${t('Tried:')} ${s.tried}`, s.now && `${t('Now:')} ${s.now}`].filter(Boolean).join('\n');
    if (!note) throw new Error('nothing to say');
    box.value = note.slice(0, 500);
    $('ai-text').textContent = 'Written from the chat. Check it before you send it.';
  } catch (err) {
    if (writing !== mine) return;
    console.warn('[summary]', err);
    $('ai-text').textContent = 'Could not write it this time. Please write a short note.';
  }
}
$('ai-go').onclick = writeSummary;
$('esc-note').oninput = () => { // my own words win
  if (!writing) return;
  writing.abort();
  writing = null;
  $('ai').hidden = true;
};
$('esc-dialog').onclose = () => { writing?.abort(); writing = null; };
$('esc-more').onclick = () => $('esc-dialog').showModal();
$('esc-send').onclick = () => {
  const picked = [...document.querySelectorAll('#esc-people input:checked')].map((b) => b.value);
  const note = $('esc-note').value.trim();
  $('esc-error').textContent = !note ? 'Write a short note, so they know what it is about.' : !picked.length ? 'Choose at least one person.' : '';
  if (note && picked.length) link.send({ type: 'escalate', note, to: picked.filter((p) => p !== 'slack'), slack: picked.includes('slack') });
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
    ready: ['You are next', `${m.from} will bring you into the call in a moment. The customer cannot see or hear you yet. The call may have live captions.`],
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
  if (m.state === 'ready') drawReadable($('join-chat'), m.chat);
  else $('join-chat').hidden = true;
  if (!live) sessionStorage.removeItem('login');
  document.title = title;
}
// Joining always takes a press. Mail programs open links by themselves to scan
// them, and that must not use up the invitation.
$('join-form').onsubmit = (e) => { e.preventDefault(); audio ??= new AudioContext(); link.send({ type: 'join', name: $('join-name').value }); };
$('join-leave').onclick = () => { if (state?.helping) wasHelping = false; link.send({ type: state?.helping ? 'ask_leave' : 'leave' }); };

// ---------------- the staff app on a phone ----------------
// On the dashboard: a QR code to open the app, and a short code to sign it in.
// A link could not do this: an iPhone home screen app starts empty and does not
// know what you had open in Safari, so typing a code there is the reliable way.
function drawPhone() {
  const { me } = state;
  $('phone').hidden = isApp || !!me.byLink;
  $('phone-text').textContent = !appUrl ? (note ? 'Ready as soon as the public link is. You can leave this page open.' : '') || 'This needs a public address. Stop liveConnect and start it with: npm start -- --online' : me.canRing ? 'Your phone is connected and will ring when someone needs help.' : 'Your phone can ring when someone needs help, even with the app closed.';
  $('phone-connect').hidden = !appUrl;
  $('phone-connect').textContent = me.canRing ? 'Connect another phone' : 'Connect my phone';
  if (!appUrl) showSteps(false);
  $('alerts').hidden = !isApp;
  // Someone may have blocked alerts in the phone settings since, so check both.
  const on = me.thisPhone === 'alerts' && window.Notification?.permission === 'granted';
  $('alerts').dataset.on = on;
  $('alerts-title').textContent = on ? 'Alerts are on' : 'Alerts are off on this phone';
  $('alerts-on').hidden = on;
  $('alerts-test').hidden = !on;
  if (!asking) $('alerts-text').textContent = on ? 'When you are available, requests ring here even with the app closed.' : 'You will miss requests when the app is closed.';
  if (isApp) keepAlertsOn();
}
$('phone-connect').onclick = () => link.send({ type: 'phone_code' });
function showCode(code) {
  $('phone-code').textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  showSteps(true);
}
// The QR code takes the place of the text, so the page never grows longer.
function showSteps(yes) {
  $('phone-steps').hidden = !yes;
  $('phone-start').hidden = yes;
}
$('phone-close').onclick = () => showSteps(false);

// Safari is strict about this key, so hand it over as raw bytes, not as text.
const keyBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

let asking = false;
async function turnOnAlerts() {
  asking = true;
  const say = (text) => ($('alerts-text').textContent = text);
  try {
    if (!pushKey) await loadInvite();
    if (!pushKey) return say('Could not reach the server. Try again in a moment.');
    if (!('serviceWorker' in navigator) || !window.PushManager) return say('This browser cannot receive alerts. On an iPhone, open liveConnect from the home screen icon.');
    if ((await Notification.requestPermission()) !== 'granted') return say('Alerts are blocked on this phone. Open its settings, then Notifications, then liveConnect, and allow them.');
    say('Turning on.');
    await navigator.serviceWorker.register('/sw.js');
    const worker = await navigator.serviceWorker.ready;
    const old = await worker.pushManager.getSubscription();
    if (old) await old.unsubscribe(); // it may belong to an earlier key
    const sub = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(pushKey) });
    asking = false;
    link.send({ type: 'phone_push', subscription: sub.toJSON() });
  } catch (err) {
    say(`Alerts could not be turned on: ${err.message}`);
  } finally {
    setTimeout(() => (asking = false), 8000);
  }
}
$('alerts-on').onclick = turnOnAlerts;

// Nobody should have to remember this. If this phone allowed alerts before, for
// example for another person, turn them on again without asking. Tried once per
// opening, so a phone that refuses is not asked over and over.
let kept = false;
async function keepAlertsOn() {
  if (kept || asking || window.Notification?.permission !== 'granted') return;
  kept = true;
  const worker = await navigator.serviceWorker?.getRegistration();
  const alive = await worker?.pushManager?.getSubscription();
  if (!alive || state.me.thisPhone !== 'alerts') turnOnAlerts();
}
$('alerts-test').onclick = () => {
  link.send({ type: 'phone_test' });
  toast('Close the app or lock your phone now. The test arrives in 5 seconds.');
};

function appSignIn(title, text) {
  $('page').hidden = $('signin').hidden = false;
  $('board').hidden = $('signin-form').hidden = $('who').hidden = $('new-form').hidden = $('to-activity').hidden = $('to-insights').hidden = true;
  $('signin-title').textContent = title;
  $('signin-text').textContent = text;
  // "standalone" exists only on iPhone and iPad. false = still inside Safari.
  const inSafari = navigator.standalone === false;
  $('install').hidden = !inSafari;
  $('code-form').hidden = inSafari;
}
const startApp = () => appSignIn(navigator.standalone === false ? 'Put liveConnect on your phone' : 'Connect this phone',
  navigator.standalone === false ? 'It takes three steps.' : 'On your laptop, open the admin page and press Connect my phone. Type the code here.');
function appDenied(code) {
  if (code === 4003) { localStorage.removeItem('phone'); return startApp(); }
  appSignIn('Open somewhere else', 'Your dashboard is open on another screen. Alerts still reach this phone.');
  $('install').hidden = true;
  $('code-form').hidden = true;
}
$('code-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const res = await fetch('/api/phone', { method: 'POST', body: JSON.stringify({ code: $('code').value.replace(/\D/g, '') }) });
    const body = await readJson(res);
    if (!res.ok) throw new Error(body.error);
    localStorage.setItem('phone', body.key);
    signIn({ staffKey: body.key });
  } catch (err) {
    $('signin-text').textContent = err instanceof TypeError ? 'Could not reach the server.' : err.message;
  }
};
// Once nobody is waiting, or the app is open, old alerts only confuse.
async function clearAlerts() {
  if (!isApp || document.hidden) return;
  const worker = await navigator.serviceWorker?.getRegistration();
  for (const n of (await worker?.getNotifications?.()) || []) if (n.tag !== 'test') n.close();
}
// Coming back to the app, for example by tapping an alert: connect again at once.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else loadInvite();
  if (!document.hidden && isApp && link && Date.now() - hiddenAt > 3000) link.refresh();
});

if (isApp) navigator.serviceWorker?.register('/sw.js').catch(() => {});
await ready;
if (!isApp && location.pathname !== '/join') account = await ask('/api/me').catch(() => account);
$('manage-link').hidden = !['owner', 'manager'].includes(account.me?.access);
const saved = isApp ? (localStorage.getItem('phone') ? { staffKey: localStorage.getItem('phone') } : null) : JSON.parse(sessionStorage.getItem('login') || 'null');
if (account.managed && !saved?.invite) account.me ? signIn({ me: true }) : showLogin();
else if (saved) signIn(saved);
else if (isApp) startApp();
else if (location.pathname === '/join') showJoin({ state: 'over' });
else $('signin').hidden = false;
