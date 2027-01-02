// example.js
// A made-up hotel, so an owner can see what the Insights page looks like before
// they have conversations of their own. It lives in memory, is always labelled
// as an example, and never touches the real data.
import fs from 'node:fs';
import { openDb, syncStaff } from './db.js';
import { clockFor, saveNote, saveStory } from './insights.js';

const HOTEL = JSON.parse(fs.readFileSync(new URL('../config/hotel.json', import.meta.url), 'utf8'));
const DAY = 24 * 60 * 60_000;

// [weight, topic, theme, what the guest says, what staff says, solved?, feeling, wish, where it hides]
const TALKS = [
  [5, 'transport', 'airport transfer', ['How do I get from the airport to the hotel?', 'Is there a shuttle tonight?', 'What does the airport transfer cost?'], 'I can book a car for you.', 0.95, 'calm', ''],
  [4, 'checkin', 'early check-in', ['We land at 7 am, can we check in early?', 'Is early check-in possible tomorrow?'], 'We can store your bags and call you.', 0.8, 'calm', ''],
  [3, 'checkin', 'late check-out', ['Can we keep the room until 3 pm? Our flight is late.', 'How much is late check-out?'], 'Late check-out is possible until 2 pm.', 0.8, 'calm', ''],
  [3, 'room', 'air conditioning', ['The air conditioning is very loud.', 'Our air conditioning does not cool the room.'], 'I will send a technician.', 0.75, 'frustrated', ''],
  [4, 'prebooking', 'pool', ['Is the pool open for children?', 'What time does the pool close?'], 'It is open until 8 pm.', 0.95, 'happy', ''],
  // Hidden 1: one weekday, one time of day.
  [4, 'room', 'hot water', ['There is no hot water in the shower again.', 'No hot water on the third floor this morning.', 'The hot water stopped after two minutes.'], 'I am sorry, I will call maintenance.', 0.35, 'angry', '', { weekday: 0, part: 0 }],
  // Hidden 2: people who wanted to spend money and could not.
  [3, 'other', 'cooking class', ['Do you offer a cooking class for guests?', 'We would love a cooking class, is there one?'], 'Sadly we do not have one.', 0.5, 'happy', 'A cooking class at the hotel'],
  [2, 'prebooking', 'cooking class', ['Before we book: do you have a cooking class?'], 'Not at the moment.', 0.4, 'calm', 'A cooking class at the hotel'],
  // Hidden 3: new this month.
  [4, 'prebooking', 'price mismatch', ['The price on the booking site is lower than your website.', 'Why is the booking site cheaper than you?'], 'Let me check that price.', 0.4, 'confused', 'The same price everywhere', { recent: true }],
];

export function exampleDb(org, zone, now = Date.now()) {
  const db = openDb(':memory:');
  const hotel = { ...HOTEL, id: 'example', language: org.language };
  syncStaff(db, hotel);
  const clock = clockFor(zone);
  let seed = 7;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647); // the same example every time
  const pick = (list) => list[Math.floor(random() * list.length)];
  const weights = TALKS.flatMap((t, i) => Array(t[0]).fill(i));
  const today = clock(now);
  const said = db.prepare('INSERT INTO messages (org_id, request_id, at, by_staff, name, text, spoken) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const event = db.prepare('INSERT INTO events (org_id, request_id, staff_id, type, at) VALUES (?, ?, ?, ?, ?)');
  const staff = [['desk1', 'Front Desk 1'], ['concierge', 'Concierge']];
  const bySeed = [];
  for (let i = 0; i < 300; i++) {
    const [, topic, theme, asks, reply, solvedRate, feeling, wish, hides = {}] = TALKS[pick(weights)];
    let ago = 1 + Math.floor(random() * (hides.recent ? 28 : 59));
    let part = pick([0, 0, 1, 2, 2, 3, 3, 3, 4]);
    if (hides.weekday !== undefined && random() < 0.8) { ago = ((today.weekday - hides.weekday + 7) % 7 || 7) + 7 * Math.floor(random() * 8); part = hides.part; }
    // Find that hour on the owner's clock, whatever their time zone is.
    let at = now - ago * DAY;
    at -= at % 3_600_000;
    for (let h = 0; h < 24 && clock(at).part !== part; h++) at += 3_600_000;
    at += Math.floor(random() * 50) * 60_000;
    if (at > now - 3_600_000) continue;
    const id = `example-${i}`;
    const missed = part === 4 ? random() < 0.45 : random() < 0.04; // Hidden 4: nights
    const solved = random() < solvedRate;
    const text = pick(asks);
    const wait = 8 + Math.floor(random() * 40);
    const talk = 90 + Math.floor(random() * 400);
    db.prepare(`INSERT INTO requests (id, org_id, token_hash, customer_name, category, description, booking_ref, state, device, language, resolved, created_at, accepted_at, ended_at)
      VALUES (?, ?, ?, 'Example guest', ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`).run(id, hotel.id, id, topic, text, missed ? 'unavailable' : 'completed', random() < 0.15 ? `returning-${Math.floor(i / 4)}` : id, pick(['en', 'en', 'en', 'de', 'zh']), missed ? null : Number(solved), at, missed ? null : at + wait * 1000, at + (wait + talk) * 1000);
    if (!missed) {
      const [who, name] = pick(staff);
      event.run(hotel.id, id, who, 'request.accepted', at + wait * 1000);
      if (random() < 0.1) event.run(hotel.id, id, who, 'escalation.asked', at + (wait + 60) * 1000);
      const start = at + wait * 1000;
      said.run(hotel.id, id, start + 5000, null, null, text, 0);
      said.run(hotel.id, id, start + 30_000, who, name, reply, 1);
      said.run(hotel.id, id, start + 60_000, null, null, solved ? 'Great, thank you!' : 'That does not really help me.', 1);
    }
    saveNote(db, hotel, { id, theme, problem: text, cause: '', wish, feeling: missed ? 'frustrated' : feeling });
    bySeed.push({ id, theme, at });
  }
  const recent = (theme) => bySeed.filter((x) => x.theme === theme && x.at > now - 30 * DAY).map((x) => x.id);
  for (const period of ['30', '7', clock(now).date.slice(0, 7)]) saveStory(db, hotel, { period, items: [
    { title: 'Guests want a cooking class, and you do not sell one', why: 'Several guests asked for the same thing, some before booking. They chose different topics, so no single report would show it.', action: 'Try one class a week and mention it on the booking page.', ids: recent('cooking class') },
    { title: 'The booking site undercuts your own website', why: 'New this month. Guests notice the lower price and hesitate to book with you directly.', action: 'Compare both prices this week.', ids: recent('price mismatch') },
  ] });
  return { db, org: hotel };
}
