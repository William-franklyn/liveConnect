// insights.js : the owner's page with every conversation and what they show
// together. The server counts (server/insights.js). The AI inside Chrome reads
// each conversation once and writes short notes, on this computer only.
import { currentLanguage, ready, t } from '/i18n.js';
import { language } from '/languages.js';
import { readJson } from '/call.js';
import { drawMenu } from '/nav.js';
import { canSummarize, findStory, openReader } from '/summary.js';

const $ = (id) => document.getElementById(id);
const PARTS = ['Morning', 'Midday', 'Afternoon', 'Evening', 'Night'];
const HOURS = ['6 to 11', '11 to 14', '14 to 18', '18 to 22', '22 to 6'];
const RESULT = { solved: 'Solved', unsolved: 'Not solved', unknown: 'Finished', missed: 'Nobody answered', left: 'Customer left before an answer', open: 'Going on now' };
const FEELING = { calm: 'Calm', happy: 'Happy', confused: 'Confused', frustrated: 'Frustrated', angry: 'Angry' };
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let pin = sessionStorage.getItem('pin') || '';
let period = '30';
let example = false;
let data = null;
let every = []; // all conversations of this period, also while searching
let picked = null; // { ids, label } after pressing a pattern or a bar
let shown = 30;
let reading = null; // the AI at work

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}
const theirs = (node) => { node.translate = false; return node; }; // people's own words
const date = (at, how) => new Date(at).toLocaleString(currentLanguage(), how);
const dayName = (n, how = 'long') => new Date(Date.UTC(2024, 0, 1 + n)).toLocaleDateString(currentLanguage(), { weekday: how, timeZone: 'UTC' }); // 1 January 2024 was a Monday
const calendar = (d, how = { month: 'short', day: 'numeric' }) => new Date(`${d}T00:00Z`).toLocaleDateString(currentLanguage(), { ...how, timeZone: 'UTC' });
const time = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);

async function ask(extra = {}) {
  const res = await fetch('/api/insights', { method: 'POST', body: JSON.stringify({ pin, period, zone, example, ...extra }) });
  const body = await readJson(res);
  if (!res.ok) throw Object.assign(new Error(body.error), { denied: res.status === 403, signIn: body.signIn });
  return body;
}
let asked = 0;
async function load(extra) {
  const mine = ++asked;
  try {
    const body = await ask({ find: $('find').value, ...extra });
    if (mine !== asked) return; // a newer question is already on its way
    data = body;
    if (!$('find').value) every = body.conversations;
    sessionStorage.setItem('pin', pin);
    $('signin').hidden = true;
    $('report').hidden = false;
    $('lost').hidden = true;
    draw();
  } catch (err) {
    if (err.signIn) return location.replace('/admin');
    $('pin-form').hidden = managed;
    if (!err.denied) { $('lost').hidden = false; return; }
    pin = '';
    sessionStorage.removeItem('pin');
    $('pin').value = '';
    $('report').hidden = true;
    $('signin').hidden = false;
    $('signin-text').textContent = err.message;
  }
}

// ---------------- drawing ----------------
function draw() {
  $('example-note').hidden = !example;
  $('example-on').hidden = example;
  const option = (value, text) => Object.assign(el('option', text), { value });
  $('period').replaceChildren(option('7', 'Last 7 days'), option('30', 'Last 30 days'), ...data.months.map((m) => option(m, calendar(`${m}-01`, { month: 'long', year: 'numeric' }))));
  $('period').value = period;
  drawTotals();
  drawPatterns();
  drawStory();
  drawCharts();
  drawList();
}

function drawTotals() {
  const { totals: now, before } = data;
  const box = (label, value, was) => {
    const d = el('div');
    d.append(el('dt', label), el('dd', value ?? 'None yet'));
    if (was !== null && was !== undefined) d.append(el('small', `Before: ${was}`));
    return d;
  };
  const seconds = (x) => (x === null || x === undefined ? null : time(x));
  const percent = (x) => (x === null || x === undefined ? null : `${x}%`);
  $('totals').replaceChildren(
    box('Conversations', now.all, before?.all), box('Solved', percent(now.solved), percent(before?.solved)), box('Nobody answered', now.missed, before?.missed),
    box('Customer left', now.left, before?.left), box('Usual wait', seconds(now.wait), seconds(before?.wait)), box('Usual length', seconds(now.talk), seconds(before?.talk)),
  );
}

// Turns one counted pattern into words.
function words(p) {
  const what = p.name && `“${p.name}”`;
  if (p.type === 'cameBack') return ['Marked solved, but they came back', `${p.n} of ${p.of} solved customers asked again within 7 days.`];
  if (p.type === 'noTopic') return [`${what} has no topic of its own`, `${p.n} conversations mention it, under different topics.`];
  if (p.type === 'rising') return [p.was ? `${what} is growing` : `${what} is new`, `${p.n} conversations now, ${p.was} in the period before.`];
  const when = p.b === 'weekday' ? dayName(p.value) : p.b === 'part' ? PARTS[p.value] : p.b === 'language' ? language(p.value).name : '';
  const title = p.b === 'unsolved' ? `${what} often ends unsolved` : p.b === 'escalated' ? `${what} often needs a colleague` : p.b === 'upset' ? `${what} upsets customers`
    : p.a === 'missed' ? `Nobody answers most often: ${when}` : p.a === 'unsolved' ? `Unsolved most often: ${when}` : `${what} peaks: ${when}`;
  return [title, `${p.n} of ${p.of} times. You would expect about ${p.usual}%.`];
}
function card(title, text, ids, more, own = false) {
  const li = el('li');
  const b = el('button');
  b.type = 'button';
  const parts = [el('strong', title), el('span', text), more && el('span', more, 'todo'), el('small', `Read ${ids.length} conversations`)].filter(Boolean);
  if (own) parts.slice(0, -1).forEach(theirs);
  b.append(...parts);
  b.onclick = () => pick(ids, title, own);
  li.append(b);
  return li;
}
function drawPatterns() {
  const none = data.totals.all < 10 ? 'You need at least 10 conversations before patterns mean anything.' : 'Nothing unusual in this period.';
  $('patterns').replaceChildren(...(data.patterns.length ? data.patterns.map((p) => card(...words(p), p.ids)) : [el('li', none, 'none')]));
}

async function drawStory() {
  const { story, wishes, unread } = data;
  $('story').replaceChildren(...(story?.items || []).map((x) => card(x.title, x.why, x.ids, x.action, true)));
  $('wishes-box').hidden = !wishes.length;
  const same = Map.groupBy(wishes, (w) => w.text.toLowerCase());
  $('wishes').replaceChildren(...[...same.values()].map((of) => {
    const b = theirs(el('button', of.length > 1 ? `${of[0].text} (${of.length})` : of[0].text));
    b.type = 'button';
    b.onclick = () => pick(of.map((w) => w.id), of[0].text, true);
    const li = el('li');
    li.append(b);
    return li;
  }));
  if (reading) return;
  $('ai-run').hidden = true;
  if (example) return ($('ai-state').textContent = 'In the example these are made up too.');
  const able = await canSummarize(aiLanguage());
  if (reading || example) return;
  const old = story && date(story.at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  if (able === 'no') $('ai-state').textContent = 'This computer cannot run the free AI in Chrome. It needs Chrome on a computer, 22 GB of free disk space and enough memory. Everything else on this page works without it.';
  else if (!data.totals.all) $('ai-state').textContent = 'Nothing to read yet.';
  else {
    $('ai-state').textContent = unread.length ? `Conversations not read yet: ${unread.length}. The AI runs inside your Chrome, so they stay on this computer.` : old ? `Last looked: ${old}` : 'All conversations are read.';
    $('ai-run').textContent = able === 'download' ? 'Download the AI and read them' : unread.length ? 'Read them now' : 'Look again';
    $('ai-run').hidden = false;
  }
}

// ---------------- charts ----------------
// Black on white, one color. Numbers stand next to the marks, so nothing
// depends on telling shades apart.
function drawCharts() {
  const { days, grid, topics, mentions, feelings } = data;
  const top = Math.max(1, ...days.map((d) => d.n));
  $('days').replaceChildren(...days.map((d) => {
    const b = el('button');
    b.type = 'button';
    b.disabled = !d.n;
    const bar = el('i');
    bar.style.height = `${(d.n / top) * 100}%`;
    b.append(bar);
    const label = `${calendar(d.date, { weekday: 'short', month: 'short', day: 'numeric' })}: ${d.n}`;
    b.setAttribute('aria-label', label);
    hint(b, label);
    b.onclick = () => { $('on-date').value = d.date; pick(null); };
    return b;
  }));
  $('days').style.setProperty('--n', days.length);
  $('days-box').hidden = !data.conversations.length; // no empty chart
  $('days-axis').replaceChildren(...[0, Math.floor((days.length - 1) / 2), days.length - 1].map((i) => el('span', calendar(days[i].date))));

  const most = Math.max(1, ...grid.flat());
  const head = el('tr');
  head.append(el('td'), ...PARTS.map((p, i) => { const th = el('th', p); th.append(el('small', HOURS[i])); return th; }));
  $('grid').replaceChildren(head, ...grid.map((row, w) => {
    const tr = el('tr');
    tr.append(el('th', dayName(w, 'short')), ...row.map((n, p) => {
      const td = el('td');
      const b = el('button', n || '');
      b.type = 'button';
      b.disabled = !n;
      const shade = Math.round(246 - (n / most) * 226);
      if (n) b.style.background = `rgb(${shade} ${shade} ${shade})`;
      if (shade < 130) b.style.color = '#fff';
      const label = `${dayName(w)}, ${t(PARTS[p])}: ${n}`;
      b.setAttribute('aria-label', label);
      hint(b, label);
      b.onclick = () => pick(every.filter((c) => c.weekday === w && c.part === p).map((c) => c.id), `${dayName(w)}, ${t(PARTS[p])}`, true);
      td.append(b);
      return td;
    }));
    return tr;
  }));

  const bars = (list) => {
    const max = Math.max(1, ...list.map((x) => x.n));
    return list.length ? list.map((x) => {
      const li = el('li');
      const b = el('button');
      b.type = 'button';
      const track = el('span', '', 'track');
      const good = el('i');
      good.style.width = `${((x.n - (x.unsolved || 0)) / max) * 100}%`;
      track.append(good);
      if (x.unsolved) { const bad = el('i', '', 'bad'); bad.style.width = `${(x.unsolved / max) * 100}%`; track.append(bad); }
      const name = el('span', x.name);
      if (x.own) theirs(name);
      b.append(name, el('b', x.unsolved ? `${x.n} (${x.unsolved})` : x.n), track);
      b.onclick = () => pick(x.ids, x.name, x.own);
      li.append(b);
      return li;
    }) : [el('li', 'Nothing yet in this period.', 'none')];
  };
  const having = (test) => every.filter(test).map((c) => c.id);
  $('mentions').replaceChildren(...bars(mentions.map((m) => ({ name: m.name, n: m.ids.length, ids: m.ids, own: true }))));
  $('topics').replaceChildren(...bars(topics.map((x) => ({ ...x, ids: having((c) => c.topic === x.name) }))));
  $('feelings-box').hidden = !feelings.length;
  $('feelings').replaceChildren(...bars(feelings.map((x) => ({ name: FEELING[x.name], n: x.n, ids: having((c) => c.note?.feeling === x.name) }))));
}
function hint(node, text) {
  const show = () => {
    const box = node.getBoundingClientRect();
    $('tip').textContent = text;
    $('tip').hidden = false;
    $('tip').style.left = `${Math.min(innerWidth - $('tip').offsetWidth - 8, Math.max(8, box.x + box.width / 2 - $('tip').offsetWidth / 2))}px`;
    $('tip').style.top = `${Math.max(8, box.y - $('tip').offsetHeight - 8)}px`;
  };
  node.onpointerenter = node.onfocus = show;
  node.onpointerleave = node.onblur = () => ($('tip').hidden = true);
}
addEventListener('scroll', () => ($('tip').hidden = true), { passive: true });

// ---------------- the list ----------------
function pick(ids, label, own = false) {
  picked = ids && { ids: new Set(ids), label, own };
  if (ids) { $('on-date').value = ''; $('on-part').value = ''; }
  const search = $('find').value;
  $('find').value = '';
  shown = 30;
  if (search) load(); else drawList();
  if (location.hash === '#insights') { jump = true; location.hash = '#list'; view(); } // from a pattern to the conversations behind it
  $('list-box').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
// Two views of the same period: reading conversations, and what they show together.
let jump = false;
function view() {
  const now = location.hash === '#insights' ? 'insights' : 'list';
  for (const s of document.querySelectorAll('[data-view]')) s.classList.toggle('elsewhere', s.dataset.view !== now);
}
addEventListener('hashchange', () => { view(); if (!jump) scrollTo(0, 0); jump = false; });
view();

function drawList() {
  const day = $('on-date').value, part = $('on-part').value;
  const list = data.conversations.filter((c) => (!picked || picked.ids.has(c.id)) && (!day || c.date === day) && (part === '' || c.part === Number(part)));
  $('filter').hidden = !picked && !day && part === '' && !$('find').value;
  $('filter-text').translate = !picked?.own;
  $('filter-text').textContent = picked ? picked.label : `${list.length} found`;
  $('list').replaceChildren(...(list.length ? list.slice(0, shown).map((c) => {
    const li = el('li');
    const b = el('button');
    b.type = 'button';
    const main = el('div');
    main.append(el('strong', c.topic), ...(c.about ? [theirs(el('span', c.about))] : []));
    const result = [RESULT[c.result], c.cameBack && 'Came back within 7 days', c.escalated && 'A colleague was asked', c.note && FEELING[c.note.feeling]].filter(Boolean);
    const line = el('span');
    line.append(...result.flatMap((x, i) => [i ? ', ' : '', el('em', x)]));
    main.append(line);
    const side = el('div');
    side.append(el('b', date(c.at, { weekday: 'short', month: 'short', day: 'numeric' })), el('span', `${date(c.at, { hour: 'numeric', minute: '2-digit' })}`), el('span', PARTS[c.part]));
    b.append(main, side);
    b.onclick = () => openTalk(c);
    li.append(b);
    return li;
  }) : [el('li', data.totals.all ? 'No conversation matches.' : 'No conversations yet in this period.', 'none')]));
  $('more-rows').hidden = list.length <= shown;
}
async function openTalk(c) {
  let talk;
  try { talk = await ask({ open: c.id }); } catch { $('lost').hidden = false; return; }
  $('talk-title').textContent = talk.topic;
  $('talk-when').textContent = [date(talk.at, { dateStyle: 'full', timeStyle: 'short' }), c.staff.join(', ')].filter(Boolean).join('. ');
  $('talk-form').textContent = [talk.customer !== 'Customer' && talk.customer, talk.description, talk.reference].filter(Boolean).join('. ');
  $('talk-lines').replaceChildren(...(talk.lines.length ? talk.lines.map((l) => {
    const p = el('p', '', l.staff ? 'mine' : '');
    const who = el('b', l.staff ? l.name : 'Customer');
    if (l.staff) theirs(who);
    const said = theirs(el('span', l.translation || l.text));
    said.dir = 'auto';
    p.append(who, said);
    if (l.translation) p.append(theirs(el('small', l.text)));
    p.append(el('time', (l.spoken ? 'Said ' : '') + date(l.at, { hour: 'numeric', minute: '2-digit' })));
    return p;
  }) : [el('p', 'No words were saved for this one.', 'none')]));
  $('talk-remove').hidden = example || !data.mayDelete;
  $('talk-remove').onclick = async () => {
    if (!confirm(t('Delete everything that was said? This cannot be undone.'))) return;
    $('talk').close();
    load({ remove: c.id });
  };
  $('talk').showModal();
  $('talk-lines').scrollTop = 0;
}

// ---------------- the AI in Chrome ----------------
// Its languages are few. In the others the notes are written in English.
const aiLanguage = () => (['en', 'es', 'ja', 'de', 'fr'].includes(currentLanguage()) ? currentLanguage() : 'en');
async function readAll() {
  const mine = (reading = new AbortController());
  const { signal } = mine;
  const code = aiLanguage();
  const tools = { code, languageName: language(code).name, signal };
  const forPeriod = period;
  const say = (text) => ($('ai-state').textContent = text);
  $('ai-run').textContent = 'Stop';
  let failed = 0;
  try {
    const todo = [...data.unread].reverse();
    say('Starting the AI');
    if (todo.length) await ask({ reading: todo.length }); // one line in the log
    if (todo.length) {
      const reader = await openReader({ ...tools, onProgress: (p) => p < 100 && say(`Downloading, ${p}%`) });
      const themes = [...data.themes];
      try {
        for (const [i, id] of todo.entries()) {
          say(`Reading ${i + 1} of ${todo.length}`);
          try {
            const note = await reader.read(await ask({ open: id, quiet: true }), themes);
            if (note.theme && !themes.includes(note.theme.toLowerCase())) themes.push(note.theme.toLowerCase());
            await ask({ note: { id, ...note } }); // saved one by one, so stopping loses nothing
          } catch (err) {
            if (signal.aborted) throw err;
            console.warn('[insights]', err);
            if (++failed > 4) throw err;
          }
        }
      } finally { reader.close(); }
    }
    say('Looking for what they have in common');
    const fresh = await ask();
    const list = fresh.conversations.filter((c) => c.note);
    if (list.length >= 3) {
      const notes = list.map((c) => [`${new Date(Date.UTC(2024, 0, 1 + c.weekday)).toLocaleDateString('en', { weekday: 'short', timeZone: 'UTC' })} ${PARTS[c.part]}`, c.topic, c.note.theme, c.note.problem, c.note.cause && `cause: ${c.note.cause}`, c.note.wish && `wish: ${c.note.wish}`, c.note.feeling, c.result].filter(Boolean).join(' | '));
      const found = await findStory({ ...tools, notes });
      await ask({ story: { period: forPeriod, items: found.map((f) => ({ title: f.title, why: f.why, action: f.action, ids: f.conversations.map((n) => list[n - 1].id) })) } });
    }
    reading = null;
  } catch (err) {
    if (!signal.aborted) console.warn('[insights]', err);
    if (reading === mine) reading = null;
    if (!signal.aborted) { await load(); return void setTimeout(() => say('The AI stopped. What it already read is saved. Try again.'), 200); }
  }
  load();
}
$('ai-run').onclick = () => { if (reading) { reading.abort(); reading = null; } else readAll(); };

// ---------------- controls ----------------
const stop = () => { reading?.abort(); reading = null; };
const fresh = () => { stop(); picked = null; shown = 30; $('find').value = $('on-date').value = $('on-part').value = ''; load(); };
$('pin-form').onsubmit = (e) => { e.preventDefault(); pin = $('pin').value; load(); };
$('pin').oninput = () => { if ($('pin').value.length === 4) $('pin-form').requestSubmit(); };
$('period').onchange = () => { period = $('period').value; fresh(); };
$('example-on').onclick = () => { example = true; period = '30'; fresh(); };
$('example-off').onclick = () => { example = false; period = '30'; fresh(); };
$('on-part').append(Object.assign(el('option', 'Any time of day'), { value: '' }), ...PARTS.map((p, i) => Object.assign(el('option', p), { value: i })));
$('on-date').onchange = $('on-part').onchange = () => { picked = null; drawList(); };
let typing;
$('find').oninput = () => { clearTimeout(typing); picked = null; typing = setTimeout(load, 250); };
$('find-form').onsubmit = (e) => e.preventDefault();
$('filter-off').onclick = () => { picked = null; $('on-date').value = $('on-part').value = ''; if ($('find').value) { $('find').value = ''; load(); } else drawList(); };
$('more-rows').onclick = () => { shown += 50; drawList(); };
addEventListener('language', () => { if (data) setTimeout(draw, 300); }); // day names come from the browser, not from the phrase book
await ready;
const account = await fetch('/api/me', { method: 'POST', body: '{}' }).then((r) => r.json()).catch(() => ({ managed: false }));
const { managed } = account;
$('company').textContent = (await fetch('/api/config').then((r) => r.json()).catch(() => ({}))).name || '';
drawMenu(account, document.querySelector('.bar'));
if (pin || managed) load(); else $('signin').hidden = false;
