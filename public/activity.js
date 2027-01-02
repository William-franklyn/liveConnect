// activity.js : the owner's silent overview. It never rings. It shows which
// rings are waiting now, how long each one took, and who picked up.
import { currentLanguage, ready, t } from '/i18n.js';
import { readJson } from '/call.js';
import { drawMenu } from '/nav.js';

const $ = (id) => document.getElementById(id);
let pin = sessionStorage.getItem('pin') || '';
let days = 1;
let drawnBlocks = '';

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}
const time = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
const names = (list) => list.map((a) => `${a.name} (${t(time(a.seconds)).replaceAll(' ', '\u00a0')})`).join(', ');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

async function load(extra) {
  const res = await fetch('/api/activity', { method: 'POST', body: JSON.stringify({ pin, days, ...extra }) });
  const body = await readJson(res);
  if (!res.ok) throw Object.assign(new Error(body.error), { denied: res.status === 403, signIn: body.signIn });
  sessionStorage.setItem('pin', pin);
  $('signin').hidden = true;
  $('report').hidden = false;
  $('lost').hidden = true;
  draw(body);
}

function draw({ totals, rings, people, slowSeconds, blocks }) {
  const waiting = rings.filter((r) => r.state === 'waiting');
  const late = waiting.filter((r) => r.slow);
  const held = rings.filter((r) => r.state === 'held');
  $('live').hidden = !waiting.length && !held.length;
  $('live').dataset.late = late.length > 0;
  $('live').replaceChildren(
    el('h1', late.length ? `Nobody has answered for ${time(Math.max(...late.map((r) => r.seconds)))}` : waiting.length ? `${plural(waiting.length, 'customer is', 'customers are')} waiting` : `${plural(held.length, 'customer is', 'customers are')} in line`),
    ...waiting.map((r) => el('p', `${r.topic}, ${time(r.seconds)}. ${r.asked.length ? `Ringing: ${r.asked.filter((a) => a.result === 'ringing').map((a) => a.name).join(', ') || 'nobody left to ask'}` : 'Nobody is available to ring'}.`)),
    ...held.map((r) => el('p', `${r.topic}, in ${r.held.name}'s line. Waiting ${time(r.seconds)} in total.`)),
  );
  document.title = late.length ? `(${late.length}) Nobody answered` : 'Activity';

  for (const b of $('period').children) b.setAttribute('aria-pressed', Number(b.dataset.days) === days);
  const box = (label, value, warn) => {
    const d = el('div', '', warn ? 'warn' : '');
    d.append(el('dt', label), el('dd', value));
    return d;
  };
  $('totals').replaceChildren(
    box('Rings', totals.rings), box('Answered', totals.answered), box('Nobody answered', totals.missed, totals.missed),
    box('Customer left', totals.left), box(`Waited over ${slowSeconds} s`, totals.slow, totals.slow), box('Usual wait', totals.usualSeconds === null ? 'None yet' : time(totals.usualSeconds)),
  );

  const TITLE = { held: 'In line', back: 'Put back for everyone', waiting: 'Waiting now', answered: 'Answered', missed: 'Nobody answered', left: 'Customer left before an answer' };
  $('rings').replaceChildren(...(rings.length ? rings.map((r) => {
    const li = el('li', '', r.slow || r.state === 'missed' ? 'warn' : '');
    const main = el('div');
    main.append(el('strong', r.state === 'answered' ? `${r.by} answered` : TITLE[r.state]), el('span', `${r.topic}${r.again ? ', asked again' : ''}`));
    if (r.held) main.append(el('span', `${r.held.name} put them in line after ${time(r.held.seconds)}`));
    const silent = r.asked.filter((a) => a.result === 'no answer');
    const no = r.asked.filter((a) => a.result === 'declined');
    if (silent.length) main.append(el('span', `Rang without an answer: ${names(silent)}`));
    if (no.length) main.append(el('span', `Declined: ${names(no)}`));
    if (!r.asked.length && !r.held) main.append(el('span', 'Nobody was available to ring'));
    if (r.ip) main.append(el('span', `Address ${r.ip}`));
    const side = el('div');
    side.append(el('b', time(r.seconds)), el('span', new Date(r.at).toLocaleString(currentLanguage(), { ...(days > 1 ? { weekday: 'short' } : {}), hour: 'numeric', minute: '2-digit' })));
    li.append(main, side);
    return li;
  }) : [el('li', 'No rings yet in this period.', 'none')]));

  $('blocked').hidden = !blocks.length;
  const now = JSON.stringify(blocks);
  if (now !== drawnBlocks) { // rebuilt only on a change, so Unblock does not move under a finger
    drawnBlocks = now;
    const day = (t) => new Date(t).toLocaleString(currentLanguage(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('blocks').replaceChildren(...blocks.map((b) => {
      const li = el('li');
      const main = el('div');
      main.append(el('strong', b.network ? 'A whole internet connection' : 'One device'), el('span', `${b.topic}. Blocked by ${b.by}, ${day(b.at)}`), el('span', `Address ${b.ip || 'unknown'}. Until ${day(b.until)}`));
      const undo = el('button', 'Unblock');
      undo.onclick = () => load({ unblock: b.id }).catch(() => ($('lost').hidden = false));
      li.append(main, undo);
      return li;
    }));
  }

  $('team').hidden = !people.length;
  $('people').replaceChildren(...people.map((p) => {
    const tr = el('tr');
    tr.append(el('td', p.name), el('td', p.rang), el('td', p.answered), el('td', p.declined), el('td', p.missed, p.missed ? 'warn' : ''));
    return tr;
  }));
  $('team-note').textContent = `Missed means it rang for ${slowSeconds} seconds or more, or nobody answered at all. If a colleague was simply faster, it does not count.`;
}

const refresh = () => load().catch((err) => {
  if (err.signIn) return location.replace('/admin');
  if (err.denied) {
    $('pin-form').hidden = managed;
    pin = '';
    sessionStorage.removeItem('pin');
    $('pin').value = '';
    $('report').hidden = true;
    $('signin').hidden = false;
    $('signin-text').textContent = err.message;
  } else $('lost').hidden = false;
});
$('pin-form').onsubmit = (e) => { e.preventDefault(); pin = $('pin').value; refresh(); };
$('pin').oninput = () => { if ($('pin').value.length === 4) $('pin-form').requestSubmit(); };
for (const b of $('period').children) b.onclick = () => { days = Number(b.dataset.days); refresh(); };
await ready;
const account = await fetch('/api/me', { method: 'POST', body: '{}' }).then((r) => r.json()).catch(() => ({ managed: false }));
const { managed } = account;
$('company').textContent = (await fetch('/api/config').then((r) => r.json()).catch(() => ({}))).name || '';
drawMenu(account, document.querySelector('.bar'));
if (pin || managed) refresh(); else $('signin').hidden = false;
setInterval(() => { if (!$('report').hidden) refresh(); }, 2000);
