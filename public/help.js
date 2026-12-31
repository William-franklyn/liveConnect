// help.js : the customer's page.
import { currentLanguage, ready } from '/i18n.js';
import { Call, connect, readJson } from '/call.js';

const $ = (id) => document.getElementById(id);
const show = (id) => {
  if ($(id).hidden) scrollTo(0, 0); // a new screen starts at the top
  for (const s of ['terms', 'ask', 'wait', 'call', 'done']) $(s).hidden = s !== id;
  $('page').hidden = id === 'call';
};
const STATUS = {
  now: 'A person is available now',
  backup: 'The main team is away, but on-call staff are available.',
  phone: 'Nobody is at the desk, but we can alert someone on their phone.',
  busy: 'Our team is helping others right now. You can still ask and wait.',
  none: 'Nobody is available right now. You can still try.',
};

let link = null;
let waitingSince = 0;
let helperId = null; // changes when the call is handed to someone else
let helper = null; // who is helping, or was before they lost connection
const call = new Call({ isStaff: false, send: (m) => link?.send(m) });

const org = await (await fetch('/api/config')).json();
$('org').textContent = org.name;
document.title = `Talk to a person at ${org.name}`;
$('ref-label').textContent = org.referenceLabel || 'Reference';
$('categories').append(...Object.entries(org.categories).map(([value, text]) => {
  const label = document.createElement('label');
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'category', value, required: true });
  const span = document.createElement('span');
  span.textContent = text;
  label.append(input, span);
  return label;
}));

async function availability() {
  if ($('ask').hidden) return;
  let status;
  try { ({ status } = await (await fetch('/api/availability')).json()); } catch {}
  $('availability').hidden = !STATUS[status];
  $('availability').textContent = STATUS[status] || '';
  $('availability').dataset.status = status || '';
}
setInterval(availability, 10000);

$('ask-form').onsubmit = async (e) => {
  e.preventDefault();
  $('ask-error').textContent = '';
  try {
    const res = await fetch('/api/requests', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: $('ask-form').elements.category.value, description: $('description').value, name: $('name').value, bookingRef: $('booking').value, agreed: org.terms, language: currentLanguage() }),
    });
    const body = await readJson(res);
    if (!res.ok) throw new Error(body.error);
    sessionStorage.setItem('request', body.token); // survives a page refresh, gone when the tab closes
    begin(body.token);
  } catch (err) {
    $('ask-error').textContent = err instanceof TypeError ? 'We could not reach the server. Check your connection and try again.' : err.message;
  }
};

function begin(token) {
  waitingSince = Date.now();
  link = connect({ requestToken: token }, {
    onRelink: () => call.relinked(),
    onLink: (up) => ($('link-lost').hidden = up),
    onDenied: (code) => over(code === 4001 ? 'This request is open in another tab.' : 'This request is no longer open.'),
    onMessage: (m) => (m.type === 'state' ? update(m) : call.handle(m)),
  });
}

function update(s) {
  if (s.state === 'routing') {
    helperId = null;
    if (helper) call.stop();
    show('wait');
    $('retry').hidden = true;
    if (helper) waitingSince = Date.now();
    $('wait-text').textContent = helper ? 'They lost connection. Finding someone else' : 'Finding you a person';
    $('wait-more').textContent = 'Keep this page open. We will connect you the moment someone accepts.';
    drawRoute(s.steps);
    helper = null;
  } else if (s.state === 'held') {
    show('wait');
    $('retry').hidden = true;
    $('wait-text').textContent = `${s.line.name} will be with you soon`;
    $('wait-more').textContent = `${s.line.place === 1 ? 'You are next in line.' : `You are number ${s.line.place} in line.`} Keep this page open. The call starts by itself.`;
    $('route').replaceChildren();
    helper = null;
  } else if (s.state === 'unavailable') {
    show('wait');
    $('retry').hidden = false;
    $('wait-text').textContent = 'We could not reach anyone just now';
    $('wait-more').textContent = 'We asked everyone who was available. You can try again.';
    drawRoute(s.steps);
    helper = null;
  } else if (s.state === 'accepted' || s.state === 'active') {
    show('call');
    const swapped = helperId && helperId !== s.helperId;
    helperId = s.helperId;
    call.start(s.iceServers);
    call.setLanguages(s.languages);
    call.setCaptions(s.captions);
    call.setPeer(org.name, s.helper, s.helperOnline);
    if (swapped) call.swap(s.helper);
    helper = s.helper;
  } else over(s.state === 'cancelled' ? 'Your request was cancelled' : 'Session ended. Thank you for getting in touch');
}

// One stop per step in the company's own chain: next, now or missed.
function drawRoute(steps) {
  $('route').replaceChildren(...steps.map((step) => {
    const li = document.createElement('li');
    li.dataset.mode = step.mode;
    const name = document.createElement('strong');
    name.textContent = step.name;
    const text = document.createElement('span');
    text.textContent = { now: waitedText(), missed: 'Could not answer', next: 'Next' }[step.mode];
    li.append(name, text);
    return li;
  }));
}
function waitedText() {
  const secs = Math.floor((Date.now() - waitingSince) / 1000);
  return `Asking now. You have waited ${secs < 60 ? `${secs} seconds` : `${Math.floor(secs / 60)} min ${secs % 60} s`}`;
}
setInterval(() => {
  const line = document.querySelector('#wait:not([hidden]) [data-mode="now"] span');
  if (line) line.textContent = waitedText();
}, 1000);

function over(text) {
  $('end-dialog').close();
  call.stop();
  link?.close();
  link = null;
  helper = null;
  helperId = null;
  sessionStorage.removeItem('request');
  $('link-lost').hidden = true;
  $('done-text').textContent = text;
  show('done');
}

// Phones cut the connection when you switch to another app, so being away for a
// moment must not cancel the request. Closing the page tells the server at once.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (link && Date.now() - hiddenAt > 3000) link.refresh();
});
addEventListener('pagehide', () => link?.send({ type: 'closing' }));
addEventListener('pageshow', (e) => { if (e.persisted) link?.refresh(); });

$('leave').onclick = () => { link?.send({ type: 'leave' }); over('Your request was cancelled'); };
$('btn-end').onclick = () => $('end-dialog').showModal();
$('end').onclick = () => link?.send({ type: 'leave' });
$('retry').onclick = () => { waitingSince = Date.now(); link?.send({ type: 'retry' }); };
$('again').onclick = () => { show('ask'); availability(); };

await ready; // so nobody sees a flash of English
const saved = sessionStorage.getItem('request');
if (saved) begin(saved);
else show('terms'); // everyone agrees first, every time they open the link
$('agree').onclick = () => { show('ask'); availability(); };
