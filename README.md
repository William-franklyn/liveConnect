# liveConnect

**Helps a customer reach a real person. If the first person does not answer, the request climbs a chain of people, up to the team lead.**

Works for any company with a different settings file. The demo uses neutral names, and there is a hotel version too.

Status: working demo. Not ready for real customer data (see [Limits](#limits)).

## Run it

Needs Node.js 22.13 or newer.

```bash
npm install
npm start
```

If a phone says the address was not found with `--online`, its Wi-Fi is blocking or has not learned the link yet. Use mobile data, or set the DNS of that Wi-Fi to `1.1.1.1` in the phone's settings.

The terminal prints two links and a QR code:

- **CUSTOMER:** what a customer opens or scans.
- **ADMIN:** the staff dashboard on your laptop. The PIN is `0000`.

To see the whole journey:

1. Open the admin link, enter the PIN and choose **William** (support team). Turn on the availability switch.
2. Open the admin link again in a second window as **Salma** (team lead) and turn that on too.
3. Scan the QR code with a phone and ask for help.
4. Do nothing there. After 20 seconds the request climbs. The steps with nobody there are skipped, so it goes straight to the team lead, who sees why each step missed it.

`http://localhost:8080/` shows a pretend company website with the button on it.

| Command | What it does |
| :--- | :--- |
| `npm start -- --online` | Also makes a free public link (needs `cloudflared`), so a customer in another country can join |
| `npm start -- --url https://...` | Uses a permanent address you already have (see [Alerts on phones](#alerts-on-phones)) |
| `npm start -- --new-keys` | Prints private links for staff who join from outside your Wi-Fi, and cancels old ones, connected phones included |
| `npm start -- --config config/hotel.json` | Runs the hotel version |
| `npm run report` | Shows how many people reached a human, and how many went all the way to the last step |
| `npm test` | Runs the automated tests |

## The chain of people

Each business writes its own chain in a settings file. There can be any number of steps, with any number of people in each. No code changes.

| `config/demo.json` (default) | `config/hotel.json` |
| :--- | :--- |
| Support team | Front desk |
| Senior support | Concierge |
| On-call support | Guest relations |
| Team lead | On-call staff |
| | Hotel manager |

```json
{
  "name": "On-call support",
  "seconds": 20,
  "mustAgree": true,
  "people": [{ "id": "oncall1", "name": "Juma", "categories": ["account"] }]
}
```

- `seconds`: how long this step has before the next one is asked too.
- `waitSeconds` (at the top of the file): how long everyone keeps ringing in total before the customer is told that nobody answered. The demo uses 180, which is 3 minutes.
- `mustAgree`: people here are only asked after they agree to be on call.
- `categories`: topics this person covers. Leave it out for all topics.

`name` at the top of the file is the brand customers see on the page and in the call. Change it to the company's own name to personalize it.

Each person's `name` is shown to the customer on their video. Use first names only. The names here are made up for the demo.

For a quick start nobody has to edit the file: on the sign-in page, type a new name, choose a team and sign in. Names added this way are kept on this laptop and can be removed from the list. Until there are real accounts, anyone with the PIN can pick any name.

Keep each `id` the same once it is in use, because it belongs to that person's history. Restart after changing the file.

A company adds the button to its own website with one line:

```html
<script src="https://YOUR-LIVECONNECT-ADDRESS/widget.js" defer></script>
```

## Escalate: quietly ask someone else for help

During a call, staff who cannot solve a problem press **Escalate**, write a short private note and choose who gets it. The customer sees nothing and the call goes on. A timer shows how long the search has taken.

The people on that list do not have liveConnect. They only receive a link. The first one to press **Join** gets it, and everyone else sees that someone is already helping. The winner waits outside the call, reading the note and the chat so far. When the staff member presses **Hand over**, the customer moves to them and sees "Yusuf has joined and will help you from here."

Each company writes its own list, with any names and labels. Leave `escalation` out and there is no Escalate button.

```json
"escalation": {
  "seconds": 300,
  "people": [{ "name": "Yusuf Ali", "label": "Accounts", "email": "yusuf@example.com" }]
}
```

**Real email addresses do not belong on GitHub.** Copy the settings to `config/private-demo.json`, which git ignores, add the emails there, and run `npm start -- --config config/private-demo.json`.

Sending needs a one-time setup. Copy `.env.example` to `.env` and fill in what you use:

- **Email:** a Gmail address and an [app password](https://support.google.com/accounts/answer/185833), not your normal password.
- **Slack:** an [incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks) for the channel your specialists read. It posts the note with a Join button.
- **Neither:** every person still gets a **Copy link** button, so you can send it by WhatsApp or anything else.

Specialists outside your Wi-Fi need `--online`, because the links use the same address as the customer link.

## Alerts on phones

Staff can put liveConnect on their phone's home screen. Their phone then rings when someone needs help, even with the app closed. It is free and there is no app store.

1. Start with a public address: `npm start -- --online`. A phone will not install the app from a Wi-Fi address.
2. On the admin page, press **Connect my phone** and scan the code.
3. iPhone (iOS 16.4 or newer): tap Share, then **Add to Home Screen**, and open liveConnect from there. Android: just continue in the browser.
4. Type the six digit code and turn on the availability switch. The same tap asks to allow alerts. If alerts are off, a red reminder stays at the top of the app.
5. Press **Send me a test** and lock the phone.

The phone rings every 4 seconds until someone accepts. It also stops when you decline or switch off, when the customer leaves, or when the last step runs out of time. An open dashboard keeps sounding too.

**A free alert cannot ring through silent mode.** Only an app from the App Store or a real phone call can.

**The address must stay the same.** The app and its alerts belong to one address. Without the setup below, `--online` uses a Cloudflare test link: it changes at every start, so the app must be added again, and since December 2026 new links can take [2 to 14 minutes or more](https://github.com/cloudflare/cloudflared/issues/1835) to work.

### A free address that never changes (do this once)

1. Install [Tailscale](https://tailscale.com/download) on the laptop and sign in.
2. Run `npm start -- --online`. liveConnect notices Tailscale and uses it by itself.
3. The first time, the terminal shows a page to open. Allow public links there. The very first link can take up to 10 minutes.

After that every start gives the same address. Phones and customers do not need Tailscale. The laptop must stay on, so a real business needs a proper server. If you have another permanent address, use `npm start -- --url https://...`.

## Activity: which rings were slow or missed

`http://localhost:8080/activity` is for the owner or manager. It never makes a sound. It shows who is waiting right now, how long every ring took, who answered, who it rang for without an answer, and totals per person. A ring that waits 40 seconds or more is marked in red. Change `slowSeconds` in the settings file to use another limit. Customer names and messages are not shown.

It uses the admin PIN and only opens on the laptop or its Wi-Fi.

## How a request moves

```mermaid
stateDiagram-v2
    [*] --> Step1: customer asks
    Step1 --> NextStep: time is up, all declined, or nobody is there
    NextStep --> LastStep: same rule, for as many steps as you set
    Step1 --> Session: someone accepts
    NextStep --> Session: someone accepts
    LastStep --> Session: the last step accepts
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
| `server/activity.js`, `public/activity.*` | The owner's overview of rings, read from the event history |
| `server/tailscale.js`, `server/tunnel.js` | The two ways to get a public address |
| `server/reach.js` | Waits until a new public link really works before showing it |
| `server/push.js`, `public/sw.js` | Alerts on phones: sending them, and showing them on the phone |
| `server/notify.js` | Sends escalation links by email and Slack |
| `server/db.js` | Tables (SQLite, built into Node) and staff keys |
| `server/app.js` | Serves pages and the small API |
| `server/safety.js` | Card number hiding, rate limits, visitor address |
| `public/call.js` | The WebRTC call, shared by both sides |
| `public/help.js`, `public/staff.js` | Customer page and staff dashboard |
| `public/backdrop.js` | The city photos. Change `MINUTES` to set how often they change |
| `public/widget.js` | The button for a company's website |

- **Two people click Accept together.** Accepting is one SQL `UPDATE ... WHERE state = 'routing' AND assigned_to IS NULL`. The database runs one at a time, so the second finds nothing left to update. A unique index also stops one person from holding two requests.
- **The circle grows, it does not move.** When step 2 is asked, step 1 can still accept, so the customer gets whoever is fastest.
- **The reasons are fair.** Each missed step is saved as no answer, busy, declined or not available. A team lead can tell a busy team from an empty one. Customers only see "Could not answer".
- **Escalation survives a restart.** The deadline is saved in the database and checked every second. A `setTimeout` would be lost if the server stopped.
- **Availability is never guessed.** "A person is available now" means someone is connected, set to available, and not busy. If the button cannot reach the server, it shows no status at all.
- **A Wi-Fi blink is not an absence.** If staff just dropped, the server waits 8 seconds before deciding nobody is there.
- **The call is direct.** Voice and video go browser to browser over WebRTC (or through a TURN relay if you set one). The server only introduces the two sides, so a call continues even while the server restarts.
- **No call collisions.** Staff always offer and customers always answer. Three empty lanes (mic, camera, screen) are agreed at the start, and `replaceTrack()` fills them later.
- **Two specialists press Join together.** The same trick as Accept: one `UPDATE ... WHERE state = 'open'`, so only one can win.
- **Phone alerts use web push.** Each browser gives us a private delivery address run by Apple, Google or Mozilla. The message is encrypted so only that phone can read it, and it holds only the topic, because alerts show on a locked screen. If the app was removed, the service says so and we forget that phone.
- **A phone is not a person.** When only phones can be reached, customers read "we can alert someone on their phone", not "a person is available now".
- **Opening an invite does not use it up.** Mail programs open links by themselves to scan them, so joining needs a press.
- **The note stays private.** The server never sends it, or the list of people, to the customer. Emails and Slack leave out the customer's name.
- **Handing over is one change in the database.** The request gets a new owner, so the old one is out at once. The two browsers then set up a new direct call.
- **Staff cannot reach other sessions.** The server looks up which session belongs to a person. The browser never names it.

## Privacy

- Mic, camera and screen are off until each person turns them on. Nothing is recorded. Chat is kept in memory only until the session ends, then deleted.
- The database does keep the name, category, description and reference the customer typed, plus a history of events.
- Before accepting, staff see only the category, the wait and which steps missed it.
- Anything that looks like a card number is hidden in chat and descriptions.
- A reference number is marked "not verified", because typing one proves nothing.

## Limits

- Customer identity is not verified yet.
- **The admin PIN is `0000` and visible in the code, so it is for demos only.** It is refused through any public address, but anyone on your Wi-Fi can use it. Real accounts must replace it.
- There is no team lead screen.
- Everyone in the chain, the team lead included, must keep the dashboard open or have a connected phone. There are no phone calls or WhatsApp alerts yet.
- One server runs one company at a time.
- There is no deletion schedule for stored requests yet.
- Strict networks need a TURN relay: set `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL`.
- The AI copilot is not built.

## Credits

Built by William Mahunda. The Onest typeface is included under the SIL Open Font License. City photos are CC0, credited in `public/cities/CREDITS.md`. Started from [Hotspot Hangout](https://github.com/William-franklyn/hotspot-hangout) by William Mahunda and Mike Maeda. The secure link, public tunnel and network helpers come from there. MIT License.
