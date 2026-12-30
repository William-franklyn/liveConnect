# liveConnect

**Helps a customer reach a real person. If the first person does not answer, the request climbs a chain of people, up to the manager.**

First customers: hotels. The same code runs a software company's support desk with a different settings file.

Status: working demo. Not ready for real customer data (see [Limits](#limits)).

## Run it

Needs Node.js 22.13 or newer.

```bash
npm install
npm start
```

The terminal prints two links and a QR code:

- **CUSTOMER:** what a guest opens or scans.
- **ADMIN:** the staff dashboard on your laptop. The PIN is `0000`.

To see the whole journey:

1. Open the admin link, enter the PIN and choose **William** (front desk). Turn on the availability switch.
2. Open the admin link again in a second window as **Salma** (hotel manager) and turn that on too.
3. Scan the QR code with a phone and ask for help.
4. Do nothing there. After 20 seconds the request climbs. The steps with nobody there are skipped, so it goes straight to the manager, who sees why each step missed it.

`http://localhost:8080/` shows a pretend hotel website with the button on it.

| Command | What it does |
| :--- | :--- |
| `npm start -- --online` | Also makes a free public link (needs `cloudflared`), so a guest in another country can join |
| `npm start -- --new-keys` | Prints private links for staff who join from outside your Wi-Fi, and cancels old ones |
| `npm start -- --config config/software-support.json` | Runs the software company version |
| `npm run report` | Shows how many people reached a human, and how many went all the way to the manager |
| `npm test` | Runs the automated tests |

## The chain of people

Each business writes its own chain in a settings file. There can be any number of steps, with any number of people in each. No code changes.

| `config/hotel.json` | `config/software-support.json` |
| :--- | :--- |
| Front desk | Support team |
| Concierge | Engineers (chosen by topic) |
| Guest relations | On-call engineer |
| On-call staff | Head of support |
| Hotel manager | |

```json
{
  "name": "On-call staff",
  "seconds": 20,
  "mustAgree": true,
  "people": [{ "id": "backup1", "name": "Juma", "categories": ["room"] }]
}
```

- `seconds`: how long this step has before the next one is asked too.
- `mustAgree`: people here are only asked after they agree to be on call.
- `categories`: topics this person covers. Leave it out for all topics.

`name` at the top of the file is the brand customers see on the page and in the call. Change it to the hotel's own name to personalize it.

Each person's `name` is shown to the customer on their video. Use first names only. The names here are made up for the demo.

Keep each `id` the same once it is in use, because it belongs to that person's history. Restart after changing the file.

A hotel adds the button to its own website with one line:

```html
<script src="https://YOUR-LIVECONNECT-ADDRESS/widget.js" defer></script>
```

## How a request moves

```mermaid
stateDiagram-v2
    [*] --> Step1: customer asks
    Step1 --> NextStep: time is up, all declined, or nobody is there
    NextStep --> LastStep: same rule, for as many steps as you set
    Step1 --> Session: someone accepts
    NextStep --> Session: someone accepts
    LastStep --> Session: the manager accepts
    LastStep --> Unavailable: time is up
    Unavailable --> Step1: customer taps Keep trying
    Session --> [*]: either side ends
    Session --> Step1: staff member loses connection for 30 s
```

## How it works under the hood

| File | Job |
| :--- | :--- |
| `server/desk.js` | The rules: who can be asked, who wins, when to climb the chain |
| `server/hub.js` | Live connections. Passes chat and call setup between the two people in a session |
| `server/db.js` | Tables (SQLite, built into Node) and staff keys |
| `server/app.js` | Serves pages and the small API |
| `server/safety.js` | Card number hiding, rate limits, visitor address |
| `public/call.js` | The WebRTC call, shared by both sides |
| `public/help.js`, `public/staff.js` | Customer page and staff dashboard |
| `public/backdrop.js` | The city photos. Change `MINUTES` to set how often they change |
| `public/widget.js` | The button for the hotel's website |

- **Two people click Accept together.** Accepting is one SQL `UPDATE ... WHERE state = 'routing' AND assigned_to IS NULL`. The database runs one at a time, so the second finds nothing left to update. A unique index also stops one person from holding two requests.
- **The circle grows, it does not move.** When step 2 is asked, step 1 can still accept, so the customer gets whoever is fastest.
- **The reasons are fair.** Each missed step is saved as no answer, busy, declined or not available. A manager can tell a busy front desk from an empty one. Customers only see "Could not answer".
- **Escalation survives a restart.** The deadline is saved in the database and checked every second. A `setTimeout` would be lost if the server stopped.
- **Availability is never guessed.** "A person is available now" means someone is connected, set to available, and not busy. If the button cannot reach the server, it shows no status at all.
- **A Wi-Fi blink is not an absence.** If staff just dropped, the server waits 8 seconds before deciding nobody is there.
- **The call is direct.** Voice and video go browser to browser over WebRTC (or through a TURN relay if you set one). The server only introduces the two sides, so a call continues even while the server restarts.
- **No call collisions.** Staff always offer and customers always answer. Three empty lanes (mic, camera, screen) are agreed at the start, and `replaceTrack()` fills them later.
- **Staff cannot reach other sessions.** The server looks up which session belongs to a person. The browser never names it.

## Privacy

- Mic, camera and screen are off until each person turns them on. Nothing is recorded, and chat is not stored.
- The database does keep the name, category, description and reference the customer typed, plus a history of events.
- Before accepting, staff see only the category, the wait and which steps missed it.
- Anything that looks like a card number is hidden in chat and descriptions.
- A booking reference is marked "not verified", because typing one proves nothing.

## Limits

- Customer identity is not verified yet.
- **The admin PIN is `0000` and visible in the code, so it is for demos only.** It is refused through the public link, but anyone on your Wi-Fi can use it. Real accounts must replace it.
- There is no manager screen.
- Everyone in the chain, the manager included, must keep the dashboard open. There are no phone or WhatsApp alerts yet.
- One server runs one company at a time.
- There is no deletion schedule for stored requests yet.
- Strict networks need a TURN relay: set `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL`.
- The AI copilot is not built.

## Credits

Built by William Mahunda. The Onest typeface is included under the SIL Open Font License. City photos are CC0, credited in `public/cities/CREDITS.md`. Started from [Hotspot Hangout](https://github.com/William-franklyn/hotspot-hangout) by William Mahunda and Mike Maeda. The secure link, public tunnel and network helpers come from there. MIT License.
