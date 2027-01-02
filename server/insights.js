// insights.js
// Turns saved conversations into something an owner can decide on: when people
// ask, what about, what goes wrong, and patterns nobody was looking for.
//
// Everything here is counting. No AI, so it works on every computer and every
// number can be traced back to conversations you can open and read. The notes
// the AI in Chrome writes (public/summary.js) are extra things to count.

const DAY = 24 * 60 * 60_000;
export const PARTS = ['Morning', 'Midday', 'Afternoon', 'Evening', 'Night'];
const partOf = (h) => (h >= 6 && h < 11 ? 0 : h >= 11 && h < 14 ? 1 : h >= 14 && h < 18 ? 2 : h >= 18 && h < 22 ? 3 : 4);

// Splits a moment into date, weekday (0 = Monday) and part of the day, as the
// owner's own clock shows it.
export function clockFor(zone) {
  const make = (timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' });
  let f;
  try { f = make(zone); } catch { f = make('UTC'); }
  return (at) => {
    const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
    const date = `${p.year}-${p.month}-${p.day}`;
    return { date, weekday: (new Date(`${date}T00:00Z`).getUTCDay() + 6) % 7, part: partOf(Number(p.hour)) };
  };
}

// ---------------- the conversations ----------------
function load(db, org, since, clock) {
  const group = (rows) => Map.groupBy(rows, (r) => r.request_id);
  const names = new Map(db.prepare('SELECT id, name FROM staff WHERE org_id = ?').all(org.id).map((s) => [s.id, s.name]));
  const events = group(db.prepare("SELECT request_id, staff_id, type, at FROM events WHERE org_id = ? AND at >= ? AND type IN ('request.accepted','escalation.asked','escalation.handed_over') ORDER BY n").all(org.id, since));
  const messages = group(db.prepare('SELECT request_id, by_staff, text, translation FROM messages WHERE org_id = ? AND at >= ? ORDER BY id').all(org.id, since));
  const notes = new Map(db.prepare('SELECT about, json FROM ai_notes WHERE org_id = ?').all(org.id).map((n) => [n.about, JSON.parse(n.json)]));
  const requests = db.prepare('SELECT * FROM requests WHERE org_id = ? AND created_at >= ? ORDER BY created_at').all(org.id, since);
  const list = requests.map((r) => {
    const happened = events.get(r.id) || [];
    const answered = happened.find((e) => e.type === 'request.accepted');
    const said = messages.get(r.id) || [];
    const theirs = [r.description, ...said.filter((m) => !m.by_staff).map((m) => m.translation || m.text)].filter(Boolean);
    return {
      id: r.id, at: r.created_at, ...clock(r.created_at), device: r.device, language: r.language || 'en',
      topic: org.categories[r.category] || r.category,
      result: answered ? (!r.ended_at ? 'open' : r.resolved === 1 ? 'solved' : r.resolved === 0 ? 'unsolved' : 'unknown') : r.state === 'unavailable' ? 'missed' : r.state === 'cancelled' ? 'left' : 'open',
      wait: answered ? Math.round((answered.at - r.created_at) / 1000) : null,
      talk: answered && r.ended_at ? Math.round((r.ended_at - answered.at) / 1000) : null,
      staff: [...new Set(happened.filter((e) => e.type !== 'escalation.asked').map((e) => names.get(e.staff_id) || 'Removed'))],
      escalated: happened.some((e) => e.type === 'escalation.asked'),
      messages: said.length, theirs: theirs.join('\n'), note: notes.get(r.id) || null,
    };
  });
  // "Solved", but the same browser asked again within a week.
  const last = new Map();
  for (const c of list) {
    const before = c.device && last.get(c.device);
    if (before?.result === 'solved' && c.at - before.at < 7 * DAY) before.cameBack = true;
    if (c.device) last.set(c.device, c);
  }
  return list;
}

// ---------------- what people mention ----------------
// Small words say nothing about the problem. One list for the app's languages.
const SMALL = new Set(`a about above after again all also am an and any are as at back be because been before being but by can cannot could day did do does doing done dont down each even every few first for from get gets getting give go goes going good got had has have having he hello help her here hey hi him his how i if im in into is isnt it its just know last like little long look make many may maybe me mean more most much must my need needs new next no not now of off ok okay on once one only or other our out over own people please problem quite really right said same say see she should show since so some somebody someone something sorry still such sure take tell than thank thanks that the their them then there these they thing things think this those though time to today told tomorrow too tried try trying two under until up us use using very wait want wanted was way we well went were what when where which while who why will with without work working works would yes yesterday yet you your yours great nice perfect good fine cool awesome welcome bye morning afternoon evening moment check minute minutes hour hours customer
el la los las un una unos unas de del al y o en con por para que no si es son esta este esto estan hay muy mas pero como cuando donde mi su sus se lo le les me te nos ya he ha han hola gracias favor puedo puede quiero tengo tiene ser estar hacer
le la les un une des du de et ou en avec pour par que qui ne pas si est sont cette ce ces il elle je tu nous vous ils mon ma mes son sa ses se on au aux dans sur plus mais comme quand bonjour merci plait puis peut veux ai as avons avez ont suis
der die das ein eine einen einem einer und oder in im mit von zu zum zur auf fur ist sind war nicht kein keine ich du er sie es wir ihr mein meine sein ihre wie was wann wo aber auch noch schon sehr bitte danke hallo kann konnen mochte habe hat haben wird bei nach
bir bu su o ve veya ile icin de da ki mi mu ben sen biz siz ne nasil neden var yok cok daha ama merhaba tesekkurler lutfen degil olarak gibi kadar istiyorum
yang di ke dari dan atau dengan untuk ini itu ada tidak bukan saya kami kita anda mereka apa bagaimana kapan dimana sudah belum bisa mau halo terima kasih tolong juga lagi akan pada
na ya wa kwa ni si la za cha vya katika hii hiyo huu mimi wewe sisi nini je sana tafadhali asante habari hapana ndiyo lakini kama au
и в во на не что я ты он она мы вы они это как но да нет у к с со из за по для от до так же бы уже еще или если меня мне мой моя вас вам нас есть был была можно здравствуйте спасибо пожалуйста
的 了 是 我 你 他 她 们 我们 你们 在 有 不 没有 和 也 就 都 要 会 能 可以 吗 呢 吧 这 那 这个 那个 一个 请 谢谢 你好 什么 怎么 很`.split(/\s+/));
const plain = (w) => w.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’]/g, '');
const cutter = new Intl.Segmenter('en', { granularity: 'word' });

// Words and two-word expressions, with the conversations they appear in.
export function mentions(list, min = 3, fold = true) {
  const found = new Map(); // key -> { name, ids }
  const add = (key, name, id) => { if (!found.has(key)) found.set(key, { name, ids: new Set() }); found.get(key).ids.add(id); };
  for (const c of list) {
    let before = null;
    for (const s of cutter.segment(c.theirs)) {
      if (!s.isWordLike) { if (/[^\s-]/.test(s.segment)) before = null; continue; }
      const key = plain(s.segment);
      const cjk = /\p{Script=Han}/u.test(key);
      const number = /^\d+$/.test(key);
      if (SMALL.has(key) || key.length < (cjk || number ? 2 : 3)) { before = null; continue; }
      const name = s.segment.toLowerCase();
      if (!number) add(key, name, c.id);
      if (before) add(`${before.key} ${key}`, `${before.name}${cjk ? '' : ' '}${name}`, c.id);
      before = { key, name };
    }
  }
  // "towels" and "towel" are one thing.
  for (const [key, m] of found) {
    const one = key.length > 4 && key.endsWith('s') && found.get(key.slice(0, -1));
    if (one) { for (const id of m.ids) one.ids.add(id); found.delete(key); }
  }
  const often = [...found].filter(([, m]) => m.ids.size >= min).map(([key, m]) => ({ key, ...m }));
  // "hot water" says more than "hot" and "water", when they mostly come together.
  const pairs = often.filter((m) => m.key.includes(' '));
  return often.filter((m) => !fold || m.key.includes(' ') || !pairs.some((p) => p.key.split(' ').includes(m.key) && p.ids.size >= m.ids.size * 0.6))
    .sort((a, b) => b.ids.size - a.ids.size);
}

// ---------------- patterns nobody asked about ----------------
const logs = [0];
const logFact = (n) => { for (let i = logs.length; i <= n; i++) logs[i] = logs[i - 1] + Math.log(i); return logs[n]; };
const choose = (n, k) => logFact(n) - logFact(k) - logFact(n - k);
// If n conversations were picked blindly out of `all`, how likely is it that
// `both` or more of them fall in a group of size k? Small = probably no accident.
export function chance(all, k, n, both) {
  let p = 0;
  for (let x = both; x <= Math.min(k, n); x++) if (n - x <= all - k) p += Math.exp(choose(k, x) + choose(all - k, n - x) - choose(all, n));
  return Math.min(1, p);
}

function patterns(now, before, org, words, themes) {
  const ids = (test) => new Set(now.filter(test).map((c) => c.id));
  const known = plain(Object.values(org.categories).join(' '));
  const things = [
    ...themes.map((m) => ({ kind: 'mention', ...m })),
    ...words.map((m) => ({ kind: 'mention', ...m })),
    ...[...new Set(now.map((c) => c.topic))].map((name) => ({ kind: 'topic', name, ids: ids((c) => c.topic === name) })),
    { kind: 'missed', name: '', ids: ids((c) => c.result === 'missed') },
    { kind: 'unsolved', name: '', ids: ids((c) => c.result === 'unsolved') },
  ];
  const groups = [
    ...[0, 1, 2, 3, 4, 5, 6].map((n) => ({ kind: 'weekday', value: n, ids: ids((c) => c.weekday === n) })),
    ...PARTS.map((_, n) => ({ kind: 'part', value: n, ids: ids((c) => c.part === n) })),
    ...[...new Set(now.map((c) => c.language))].map((l) => ({ kind: 'language', value: l, ids: ids((c) => c.language === l) })),
    { kind: 'unsolved', ids: ids((c) => c.result === 'unsolved') },
    { kind: 'escalated', ids: ids((c) => c.escalated) },
    { kind: 'upset', ids: ids((c) => ['frustrated', 'angry'].includes(c.note?.feeling)) },
  ];
  const tests = [];
  for (const a of things) {
    if (a.ids.size < 4) continue;
    for (const b of groups) {
      if (a.kind === b.kind || b.ids.size === now.length || !b.ids.size) continue;
      if (['missed', 'unsolved'].includes(a.kind) && !['weekday', 'part', 'language'].includes(b.kind)) continue; // too obvious
      if (a.kind === 'mention' && b.kind === 'language') continue; // the same thing is another word in another language
      const both = [...a.ids].filter((id) => b.ids.has(id));
      const usual = b.ids.size / now.length;
      const p = chance(now.length, b.ids.size, a.ids.size, both.length);
      tests.push({ p, ok: both.length >= 4 && both.length / a.ids.size >= usual * 1.6, type: 'together', a: a.kind, name: a.name, b: b.kind, value: b.value ?? null, n: both.length, of: a.ids.size, usual: Math.round(usual * 100), ids: both });
    }
  }
  // Something that is mentioned much more than in the period before.
  if (before.length >= 10) {
    const old = new Map(mentions(before, 1, false).map((m) => [m.key, m.ids.size]));
    for (const m of words) {
      const was = old.get(m.key) || 0;
      const p = chance(now.length + before.length, now.length, m.ids.size + was, m.ids.size);
      tests.push({ p, ok: m.ids.size >= 4 && m.ids.size / now.length >= 2 * (was / before.length), type: 'rising', name: m.name, n: m.ids.size, was, ids: [...m.ids] });
    }
  }
  // Looking at hundreds of combinations always turns up some accidents. This
  // rule (Benjamini-Hochberg) keeps the expected share of accidents near 1 in 10.
  tests.sort((x, y) => x.p - y.p);
  const line = tests.findLastIndex((x, i) => x.p <= ((i + 1) / tests.length) * 0.1);
  const seen = new Map();
  const found = [];
  for (const { p, ok, ...x } of tests.slice(0, line + 1)) {
    // The same story told twice (another word, the same conversations) is skipped.
    const story = `${x.type}:${x.b}:${x.value}`;
    const same = (seen.get(story) || []).some((s) => x.ids.filter((id) => s.has(id)).length >= x.ids.length * 0.5);
    if (!ok || same) continue;
    seen.set(story, [...(seen.get(story) || []), new Set(x.ids)]);
    found.push(x);
  }
  const facts = [];
  const back = now.filter((c) => c.cameBack);
  if (back.length >= 2) facts.push({ type: 'cameBack', n: back.length, of: now.filter((c) => c.result === 'solved').length, ids: back.map((c) => c.id) });
  // Often mentioned, but the company has no topic for it.
  const hidden = words.filter((m) => m.ids.size >= Math.max(4, now.length * 0.05) && m.ids.size <= Math.max(4, now.length * 0.4) && !m.key.split(' ').some((w) => known.includes(w)) && new Set(now.filter((c) => m.ids.has(c.id)).map((c) => c.topic)).size > 1).slice(0, 2);
  for (const m of hidden) facts.push({ type: 'noTopic', name: m.name, n: m.ids.size, ids: [...m.ids] });
  return [...facts, ...found.slice(0, 8)];
}

// ---------------- the whole picture ----------------
const middle = (list) => (list.length ? list.toSorted((a, b) => a - b)[Math.floor((list.length - 1) / 2)] : null);
function totals(list) {
  const judged = list.filter((c) => ['solved', 'unsolved'].includes(c.result));
  return {
    all: list.length, missed: list.filter((c) => c.result === 'missed').length, left: list.filter((c) => c.result === 'left').length,
    solved: judged.length ? Math.round((judged.filter((c) => c.result === 'solved').length / judged.length) * 100) : null,
    wait: middle(list.map((c) => c.wait).filter((x) => x !== null)), talk: middle(list.map((c) => c.talk).filter((x) => x !== null)),
  };
}
const count = (list, key) => [...Map.groupBy(list, key)].map(([name, of]) => ({ name, ids: of.map((c) => c.id), unsolved: of.filter((c) => ['unsolved', 'missed'].includes(c.result)).length })).sort((a, b) => b.ids.length - a.ids.length);

// period: a number of days ("7", "30") or a month ("2026-12").
export function insights(db, org, { period = '30', zone = 'UTC', now = Date.now(), find = '' } = {}) {
  const clock = clockFor(zone);
  const every = load(db, org, now - 400 * DAY, clock);
  const month = /^\d{4}-\d{2}$/.test(period);
  let current, before;
  const days = [];
  if (month) {
    const [y, m] = period.split('-').map(Number);
    const earlier = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
    current = every.filter((c) => c.date.startsWith(period));
    before = every.filter((c) => c.date.startsWith(earlier));
    for (let d = new Date(Date.UTC(y, m - 1, 1)); d.getUTCMonth() === m - 1; d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
  } else {
    const n = period === '7' ? 7 : 30;
    const back = (k) => new Date(Date.parse(`${clock(now).date}T00:00Z`) - k * DAY).toISOString().slice(0, 10);
    for (let k = n - 1; k >= 0; k--) days.push(back(k));
    const start = back(2 * n - 1);
    current = every.filter((c) => c.date >= days[0]);
    before = every.filter((c) => c.date >= start && c.date < days[0]);
  }
  const words = mentions(current);
  const themes = count(current.filter((c) => c.note?.theme), (c) => c.note.theme).map((x) => ({ key: x.name, name: x.name, ids: new Set(x.ids) }));
  const story = db.prepare('SELECT json, at FROM ai_notes WHERE org_id = ? AND about = ?').get(org.id, `story:${period}`);
  const wanted = plain(String(find).trim());
  const hits = wanted && new Set(db.prepare('SELECT request_id, text, translation FROM messages WHERE org_id = ?').all(org.id).filter((m) => plain(`${m.text} ${m.translation || ''}`).includes(wanted)).map((m) => m.request_id));
  const show = wanted ? current.filter((c) => hits.has(c.id) || plain(`${c.theirs} ${c.topic} ${c.staff.join(' ')}`).includes(wanted)) : current;
  return {
    now, period, months: [...new Set(every.map((c) => c.date.slice(0, 7)))].reverse(),
    totals: totals(current), before: before.length ? totals(before) : null,
    days: days.map((date) => ({ date, n: current.filter((c) => c.date === date).length })),
    grid: [0, 1, 2, 3, 4, 5, 6].map((w) => PARTS.map((_, p) => current.filter((c) => c.weekday === w && c.part === p).length)),
    topics: count(current, (c) => c.topic).map(({ ids, ...x }) => ({ ...x, n: ids.length })),
    mentions: (themes.length >= 3 ? themes : words).slice(0, 10).map((m) => ({ name: m.name, ids: [...m.ids] })),
    feelings: count(current.filter((c) => c.note?.feeling), (c) => c.note.feeling).map(({ name, ids }) => ({ name, n: ids.length })),
    wishes: current.filter((c) => c.note?.wish).map((c) => ({ id: c.id, text: c.note.wish })).slice(-12).reverse(),
    patterns: patterns(current, before, org, words, themes),
    story: story ? { items: JSON.parse(story.json), at: story.at } : null,
    unread: current.filter((c) => !c.note && c.theirs && c.result !== 'open').map((c) => c.id),
    themes: [...new Set(every.filter((c) => c.note?.theme).map((c) => c.note.theme))].slice(-40),
    conversations: show.toReversed().slice(0, 3000).map(({ device, theirs, cameBack, ...c }) => ({ ...c, cameBack: !!cameBack, about: theirs.split('\n')[0]?.slice(0, 140) || '' })),
  };
}

// One conversation, word for word.
export function conversation(db, org, id) {
  const r = db.prepare('SELECT * FROM requests WHERE org_id = ? AND id = ?').get(org.id, String(id));
  if (!r) return null;
  return {
    id: r.id, at: r.created_at, ended: r.ended_at, customer: r.customer_name, topic: org.categories[r.category] || r.category, description: r.description, reference: r.booking_ref,
    lines: db.prepare('SELECT at, by_staff, name, text, translation, spoken FROM messages WHERE org_id = ? AND request_id = ? ORDER BY id').all(org.id, r.id)
      .map((m) => ({ at: m.at, staff: !!m.by_staff, name: m.name, text: m.text, translation: m.translation, spoken: !!m.spoken })),
  };
}

// ---------------- notes written by the AI in the owner's browser ----------------
const FEELINGS = ['calm', 'happy', 'confused', 'frustrated', 'angry'];
const short = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const put = (db, org, about, value) => db.prepare('INSERT OR REPLACE INTO ai_notes (org_id, about, json, at) VALUES (?, ?, ?, ?)').run(org.id, about, JSON.stringify(value), Date.now());

export function saveNote(db, org, { id, theme, problem, cause, wish, feeling } = {}) {
  if (!conversation(db, org, id)) return;
  put(db, org, String(id), { theme: short(theme, 40).toLowerCase(), problem: short(problem, 200), cause: short(cause, 200), wish: short(wish, 200), feeling: FEELINGS.includes(feeling) ? feeling : 'calm' });
}
export function saveStory(db, org, { period, items } = {}) {
  if (!/^(7|30|\d{4}-\d{2})$/.test(period) || !Array.isArray(items)) return;
  put(db, org, `story:${period}`, items.slice(0, 5).map((x) => ({ title: short(x.title, 160), why: short(x.why, 300), action: short(x.action, 200), ids: (Array.isArray(x.ids) ? x.ids : []).map(String).slice(0, 60) })).filter((x) => x.title && x.ids.length > 1));
}
// Everything somebody said, gone. The empty request stays, so the counts stay right.
export function removeConversation(db, org, id) {
  db.prepare('DELETE FROM messages WHERE org_id = ? AND request_id = ?').run(org.id, String(id));
  db.prepare("DELETE FROM ai_notes WHERE org_id = ? AND (about = ? OR about LIKE 'story:%')").run(org.id, String(id)); // a story may quote it
  db.prepare("UPDATE requests SET customer_name = 'Customer', description = '', booking_ref = '' WHERE org_id = ? AND id = ?").run(org.id, String(id));
}
