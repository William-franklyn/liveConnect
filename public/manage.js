// manage.js : the place for owners and managers. Is everything ready, who is on
// the team, who did what, and the company's data.
import { currentLanguage, ready, setLanguage, t } from '/i18n.js';
import { COMPLETE, LANGUAGES, fillLanguages, language } from '/languages.js';
import { initials, readJson } from '/call.js';

const $ = (id) => document.getElementById(id);
const ON_ASK = 999;
const TABS = ['overview', 'team', 'log', 'settings'];
let me = null;
let people = [];
let steps = [];
let info = null;
let editing = null; // the person in the dialog, or null for a new one

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
}
const own = (node) => { node.translate = false; return node; }; // names are not ours to translate
const date = (at) => new Date(at).toLocaleString(currentLanguage(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const time = (s) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`);
const isOwner = () => me?.access === 'owner';
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($('toast').hidden = true), 6000);
}
async function ask(path, body = {}) {
  const res = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
  const answer = await readJson(res);
  if (answer.signIn) location.replace('/admin');
  if (!res.ok) throw new Error(answer.error);
  $('lost').hidden = true;
  return answer;
}
const why = (err) => (err instanceof TypeError ? 'Could not reach the server.' : err.message);

// ---------------- overview ----------------
const CHECKS = {
  team: ['Two people can sign in', 'Add someone on the Team page, so calls are answered when you are away.'],
  phone: ['A phone rings for new requests', 'Open your dashboard and press Connect my phone.'],
  call: ['A call was made in the last 7 days', 'Scan the customer code with a phone and try the whole journey.'],
  email: ['Emails go out', 'Set up the company email, then send yourself a test under Settings and data.'],
  address: ['The public address never changes', 'A free link changes at every restart. Use Tailscale or your own address, see docs/GUIDE.md.'],
  relay: ['Calls work on strict networks', 'Some office and hotel networks block direct calls. Add a TURN relay, see docs/GUIDE.md.'],
  backup: ['There is a fresh backup', 'Press Back up now under Settings and data.'],
};
function drawOverview() {
  const { today, checklist, company } = info;
  $('company').textContent = company.name;
  const box = (label, value, warn) => { const d = el('div', '', warn ? 'warn' : ''); d.append(el('dt', label), el('dd', value)); return d; };
  $('totals').replaceChildren(box('Rings', today.rings), box('Answered', today.answered), box('Nobody answered', today.missed, today.missed), box('Usual wait', today.usualSeconds === null ? 'None yet' : time(today.usualSeconds)), box('Online now', info.online));
  const open = checklist.filter((c) => !c.ok).length;
  $('ready-title').textContent = open ? `Before you launch: ${open} left` : 'Ready to launch';
  $('checklist').replaceChildren(...checklist.toSorted((a, b) => a.ok - b.ok).map(({ id, ok }) => {
    const li = el('li', '', ok ? 'ok' : 'open');
    const main = el('div');
    main.append(el('strong', CHECKS[id][0]), ...(ok ? [] : [el('span', CHECKS[id][1])]));
    li.append(main, el('b', ok ? 'Done' : 'To do'));
    return li;
  }));
}

// ---------------- team ----------------
const ACCESS = { owner: 'Owner', manager: 'Manager', staff: 'Staff' };
const presence = (p) => (p.online ? (p.available ? 'Online, available' : 'Online, not available') : p.account === 'invited' ? 'Invited, has not signed in yet' : p.account === 'none' ? 'No account yet' : p.seen ? `Last here ${date(p.seen)}` : 'Signed out');
const mayEdit = (p) => isOwner() || p.access === 'staff' || p.id === me.id;
function drawTeam() {
  const ready = people.filter((p) => p.account === 'active').length;
  $('team-text').textContent = `${people.length} on the team, ${ready} can sign in`;
  $('team').replaceChildren(...people.map((p) => {
    const li = el('li');
    const b = el('button');
    b.type = 'button';
    b.disabled = !mayEdit(p);
    const main = el('div');
    const work = el('span');
    work.append(el('em', p.role || p.step));
    main.append(own(el('strong', p.name)), work, el('span', presence(p)));
    const side = el('div');
    side.append(el('b', ACCESS[p.access]), ...(p.phones ? [el('span', 'Phone connected')] : []));
    b.append(own(el('i', initials(p.name))), main, side);
    b.onclick = () => openPerson(p);
    li.append(b);
    return li;
  }));
  const chosen = $('log-person').value;
  $('log-person').replaceChildren(Object.assign(el('option', 'Anyone'), { value: '' }), ...people.map((p) => own(Object.assign(el('option', p.name), { value: p.id }))));
  $('log-person').value = chosen;
}
function openPerson(p) {
  editing = p;
  $('person-title').textContent = p ? 'Change person' : 'Add person';
  $('person-state').textContent = p ? presence(p) : 'They get a link to choose their own password.';
  $('p-name').value = p?.name || '';
  $('p-email').value = p?.email || '';
  $('p-email').required = !p || p.account === 'active';
  $('p-role').value = p?.role || '';
  $('p-step').replaceChildren(...steps.map((name, i) => Object.assign(el('option', name), { value: i })), Object.assign(el('option', 'Only when a colleague asks'), { value: ON_ASK }));
  $('p-step').value = p ? p.stepNumber : 0;
  $('p-access').value = p?.access || 'staff';
  $('p-access-box').hidden = !isOwner();
  $('person-error').textContent = '';
  $('p-save').textContent = p ? 'Save' : 'Add and invite';
  $('p-more').hidden = !p;
  $('p-invite').textContent = p?.account === 'active' ? 'New password link' : 'Invite';
  $('p-signout').hidden = p?.account !== 'active';
  $('p-remove').hidden = p?.id === me.id;
  if (!$('person-box').open) $('person-box').showModal();
}
async function change(body, done) {
  try {
    const answer = await ask('/api/admin', body);
    ({ staff: people, steps } = answer);
    drawTeam();
    $('person-box').close();
    if (done) done(answer);
    return answer;
  } catch (err) {
    $('person-error').textContent = why(err);
    if (!$('person-box').open) toast(why(err)); // the dialog closed already
  }
}
const invite = (id) => change({ invite: id }, ({ link, mailed, who }) => {
  $('link-title').textContent = `Link for ${who}`;
  $('link-text').textContent = mailed ? 'We sent this link by email. It works once, for 7 days.' : 'Send this link to them yourself. It works once, for 7 days.';
  $('link-url').value = link;
  $('link-copy').textContent = 'Copy link';
  $('link-box').showModal();
});
$('add').onclick = () => openPerson(null);
$('p-close').onclick = () => $('person-box').close();
$('person-form').onsubmit = async (e) => {
  e.preventDefault();
  const p = { name: $('p-name').value, email: $('p-email').value, role: $('p-role').value, step: Number($('p-step').value), ...(isOwner() ? { access: $('p-access').value } : {}) };
  $('p-save').disabled = true;
  if (editing) await change({ edit: { ...p, id: editing.id } }, () => toast('Saved'));
  else {
    const made = await change({ add: p });
    if (made) await invite(made.id);
  }
  $('p-save').disabled = false;
};
$('p-invite').onclick = () => invite(editing.id);
$('p-signout').onclick = () => { if (confirm(t('Sign this person out on every computer and phone?'))) change({ signOut: editing.id }, () => toast('Signed out everywhere')); };
$('p-remove').onclick = () => { if (confirm(t(`Remove ${editing.name} from the list?`))) change({ remove: editing.id }, () => toast('Removed')); };
$('link-url').onfocus = () => $('link-url').select();
$('link-copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('link-url').value); $('link-copy').textContent = 'Copied'; } catch { $('link-url').select(); }
};

// ---------------- log ----------------
const DID = {
  'signed.in': 'Signed in', 'signed.out': 'Signed out', 'signin.failed': 'Sign-in failed', 'owner.created': 'Owner account created', 'password.set': 'Chose a password', 'password.forgot': 'Asked for a new password', 'password.link': 'New password link made',
  'person.added': 'Added to the team', 'person.changed': 'Details changed', 'person.invited': 'Invited', 'person.removed': 'Removed from the team', 'access.changed': 'Role changed', 'signed.out.everywhere': 'Signed out everywhere', 'language.changed': 'Company language changed',
  'email.tested': 'Test email sent', 'backup.made': 'Backup made', 'backup.downloaded': 'Backup downloaded', exported: 'Data downloaded', 'conversation.read': 'Conversation opened', 'conversation.deleted': 'Conversation deleted', 'conversations.ai': 'The AI read conversations', 'customer.unblocked': 'Customer unblocked', 'customer.blocked': 'Customer blocked',
  'request.created': 'New request', 'request.accepted': 'Answered', 'session.ended': 'Call ended', 'request.cancelled': 'Customer left', 'request.unavailable': 'Nobody answered', 'escalation.asked': 'Asked colleagues for help', 'escalation.handed_over': 'Took over the call',
  'later.asked': 'Customer asked for a follow-up', 'later.sent': 'Follow-up sent', 'later.fixed': 'Customer says it works',
};
const WHAT = { requests: 'Requests', conversations: 'Conversations', followups: 'Follow-ups', log: 'Log' };
const DETAIL = { name: 'Name', role: 'Role', email: 'Email', team: 'Team', ...ACCESS };
let next = null;
async function loadLog(more = false) {
  try {
    const page = await ask('/api/manage', { log: { kind: $('log-kind').value, person: $('log-person').value, before: more ? next : null } });
    next = page.next;
    const lines = page.lines.map((l) => {
      const li = el('li', '', l.action === 'signin.failed' ? 'warn' : '');
      const main = el('div');
      main.append(el('strong', DID[l.action] || l.action));
      const about = WHAT[l.about] && l.action === 'exported' ? el('span', WHAT[l.about]) : l.about && (l.action.includes('person') || /^(access|signed|signin|password|backup)/.test(l.action) ? own(el('span', l.about)) : el('span', l.about));
      if (about) main.append(about);
      if (l.action === 'language.changed') main.append(own(el('span', language(l.detail).name)));
      else if (l.detail) { const d = el('span'); d.append(...l.detail.split(/(, | > )/).map((x) => (DETAIL[x] ? el('em', DETAIL[x]) : x))); main.append(d); }
      const side = el('div');
      side.append(el('b', date(l.at)), ...(l.by ? [own(el('span', l.by))] : []), ...(l.ip ? [own(el('span', l.ip))] : []));
      li.append(main, side);
      return li;
    });
    if (more) $('log').append(...lines); else $('log').replaceChildren(...(lines.length ? lines : [el('li', 'Nothing here yet.', 'none')]));
    $('log-more').hidden = !next;
  } catch { $('lost').hidden = false; }
}
$('log-kind').onchange = $('log-person').onchange = () => loadLog();
$('log-more').onclick = () => loadLog(true);

// ---------------- settings and data ----------------
function drawSettings() {
  for (const s of document.querySelectorAll('[data-owner]')) s.hidden = !isOwner();
  $('owners-only').hidden = isOwner();
  if (!$('language-form').contains(document.activeElement)) {
    fillLanguages($('company-language'), info.company.language || 'en', LANGUAGES.filter((l) => COMPLETE.includes(l.code)));
    $('company-guests').checked = info.company.guests === 'auto';
  }
  $('email-text').textContent = info.email ? 'Invitations, follow-ups and escalations go out from the address in your .env file.' : 'Email is not set up yet. Until then you copy links and send them yourself. See "Email" in docs/GUIDE.md.';
  $('test-email').hidden = !info.email;
  const c = info.counts;
  $('counts').textContent = `${c.requests} requests, ${c.conversations} conversations, ${c.followups} follow-ups, ${c.log} log lines`;
  const size = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1000)} KB`);
  $('backups').replaceChildren(...(info.backups.length ? info.backups.map((b) => {
    const li = el('li');
    const main = el('div');
    main.append(el('strong', date(b.at)), own(el('span', size(b.size))));
    const a = el('a', 'Download', 'button');
    a.href = `/api/backup?name=${encodeURIComponent(b.name)}`;
    a.download = b.name;
    li.append(main, a);
    return li;
  }) : [el('li', 'No backup yet.', 'none')]));
}
async function act(button, body, done) {
  button.disabled = true;
  try { info = await ask('/api/manage', body); drawOverview(); drawSettings(); toast(done); } catch (err) { toast(why(err)); }
  button.disabled = false;
}
$('test-email').onclick = (e) => act(e.target, { testEmail: true }, 'Sent. Look in your inbox.');
$('back-up').onclick = (e) => act(e.target, { backUp: true }, 'Backup made');
$('language-form').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await ask('/api/admin', { company: { language: $('company-language').value, guests: $('company-guests').checked ? 'auto' : 'company' } });
    setLanguage($('company-language').value, false);
    toast('Saved');
  } catch (err) { toast(why(err)); }
};

// ---------------- moving around ----------------
function tab() {
  const now = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'overview';
  for (const x of TABS) $(`tab-${x}`).hidden = x !== now;
  for (const a of $('tabs').children) a.hash === `#${now}` ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
  if (now === 'log' && me) loadLog();
  scrollTo(0, 0);
}
addEventListener('hashchange', tab);
async function refresh() {
  try {
    const [a, b] = await Promise.all([ask('/api/manage'), $('person-box').open ? null : ask('/api/admin')]);
    info = a;
    if (b) ({ staff: people, steps } = b);
    drawOverview();
    drawSettings();
    if (b && JSON.stringify(people) !== refresh.last) { refresh.last = JSON.stringify(people); drawTeam(); } // only on a change, so nothing moves under a finger
  } catch { $('lost').hidden = false; }
}
$('owner-form').onsubmit = async (e) => {
  e.preventDefault();
  if ($('owner-password').value !== $('owner-again').value) return ($('signin-text').textContent = 'The two passwords are not the same.');
  try {
    await ask('/api/owner', { name: $('owner-name').value, email: $('owner-email').value, password: $('owner-password').value });
    sessionStorage.clear(); // forget the demo PIN
    location.replace('/manage');
    location.reload();
  } catch (err) { $('signin-text').textContent = why(err); }
};
addEventListener('language', () => { if (me) setTimeout(() => { drawTeam(); drawOverview(); drawSettings(); }, 300); });

await ready;
const start = await ask('/api/me').catch(() => null);
me = start?.me;
if (!start) $('signin-text').textContent = 'Could not reach the server.';
if (!start?.managed) {
  $('signin').hidden = false;
  $('owner-form').hidden = !start?.mayCreate;
  if (start && !start.mayCreate) $('signin-text').textContent = 'The owner account can only be created on the laptop that runs liveConnect.';
} else if (!me) location.replace('/admin');
else if (me.access === 'staff') location.replace('/admin');
else {
  $('report').hidden = false;
  await refresh();
  tab();
  setInterval(refresh, 5000);
}
