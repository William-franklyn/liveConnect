// help.js : the customer's page.
import { Call, connect } from '/call.js';

const $ = (id) => document.getElementById(id);
const show = (id) => { for (const s of ['ask', 'wait', 'call', 'done']) $(s).hidden = s !== id; $('availability').hidden = id !== 'ask'; };
const STATUS = {
  now: 'A person is available now.',
  backup: 'The main team is away, but on-call staff are available.',
  busy: 'Our team is helping others right now. You can still ask and wait.',
  none: 'Nobody is available right now. You can still try.',
};

let link = null;
let helper = null; // who is helping, or was before they lost connection
const call = new Call({ isStaff: false, send: (m) => link?.send(m) });

const org = await (await fetch('/api/config')).json();
$('heading').textContent = `Talk to a person at ${org.name}`;
$('ref-label').textContent = org.referenceLabel || 'Reference';
$('category').append(new Option('Choose one', ''), ...Object.entries(org.categories).map(([k, v]) => new Option(v, k)));

async function availability() {
  if ($('ask').hidden) return;
  let status;
  try { ({ status } = await (await fetch('/api/availability')).json()); } catch {}
  $('availability').hidden = !STATUS[status];
  $('availability').textContent = STATUS[status] || '';
  $('availability').dataset.status = status || '';
}
setInterval(availability, 10000);

$('ask').onsubmit = async (e) => {
  e.preventDefault();
  $('ask-error').textContent = '';
  try {
    const res = await fetch('/api/requests', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ category: $('category').value, description: $('description').value, name: $('name').value, bookingRef: $('booking').value }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    sessionStorage.setItem('request', body.token); // survives a page refresh, gone when the tab closes
    begin(body.token);
  } catch (err) {
    $('ask-error').textContent = err instanceof TypeError ? 'We could not reach the server. Check your connection and try again.' : err.message;
  }
};

function begin(token) {
  link = connect({ requestToken: token }, {
    onRelink: () => call.relinked(),
    onLink: (up) => ($('link-lost').hidden = up),
    onDenied: (code) => over(code === 4001 ? 'This request is open in another tab.' : 'This request is no longer open.'),
    onMessage: (m) => (m.type === 'state' ? update(m) : call.handle(m)),
  });
}

function update(s) {
  if (s.state === 'routing') {
    if (helper) call.stop();
    show('wait');
    $('retry').hidden = true;
    $('wait-text').textContent = helper ? `${helper} lost connection. We are finding someone else.`
      : s.tier === 'primary' ? 'We are asking the team now.' : 'The main team has not answered. We are asking on-call staff.';
    $('wait-more').textContent = 'Keep this page open. We will tell you when a person accepts.';
  } else if (s.state === 'unavailable') {
    show('wait');
    $('retry').hidden = false;
    $('wait-text').textContent = 'We could not reach anyone just now.';
    $('wait-more').textContent = 'We asked everyone who was available and nobody could take your request. You can try again.';
    helper = null;
  } else if (s.state === 'accepted' || s.state === 'active') {
    show('call');
    call.start(s.iceServers);
    $('peer').textContent = s.helperOnline ? `${s.helper} is with you` : `${s.helper} is reconnecting`;
    helper = s.helper;
  } else over(s.state === 'cancelled' ? 'Your request was cancelled.' : 'This session has ended. Thank you.');
}

function over(text) {
  call.stop();
  link?.close();
  link = null;
  helper = null;
  sessionStorage.removeItem('request');
  $('link-lost').hidden = true;
  $('done-text').textContent = text;
  show('done');
}

$('leave').onclick = () => { link?.send({ type: 'leave' }); over('Your request was cancelled.'); };
$('end').onclick = () => link?.send({ type: 'leave' });
$('retry').onclick = () => link?.send({ type: 'retry' });
$('again').onclick = () => { show('ask'); availability(); };

const saved = sessionStorage.getItem('request');
if (saved) begin(saved);
else { show('ask'); availability(); }
