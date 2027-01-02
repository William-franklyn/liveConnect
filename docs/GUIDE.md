# liveConnect guide

Setup and details. For what liveConnect is, start with the [README](https://github.com/William-franklyn/liveConnect#readme).

- **Set up:** [Run it](#run-it), [From demo to real company](#from-demo-to-real-company), [The chain of people](#the-chain-of-people), [Alerts on phones](#alerts-on-phones), [Languages](#languages), [A real face on the website](#a-real-face-on-the-website), [Strict networks](#strict-networks)
- **During a call:** [Hold for me](#hold-for-me-a-personal-line), [Escalate](#escalate-quietly-ask-someone-else-for-help), [Sharing a screen or a video with sound](#sharing-a-screen-or-a-video-with-sound), [Terms and live captions](#terms-and-live-captions), [Blocking someone](#blocking-someone), [Follow-ups](#follow-ups-keep-me-posted-schedule-a-call)
- **Managing:** [Activity](#activity-which-rings-were-slow-or-missed), [Insights](#insights-what-your-conversations-tell-you)
- **For developers:** [How it works under the hood](#how-it-works-under-the-hood)

## Run it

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

## From demo to real company

Out of the box, liveConnect is a demo: everyone shares the PIN `0000`. To make it real:

1. On the laptop, open `http://localhost:8080/manage` and create your **owner account**. From that moment the PIN stops working everywhere, and the old private staff links too.
2. On **Team**, remove the example people and press **Add person** for each real one. They get a link by email, or you copy it, and choose their own password. The link works once, for 7 days.
3. Work through **Before you launch** on the Overview. It checks that two people can sign in, a phone rings, a call was made, emails go out, the public address is permanent, calls work on strict networks, and there is a backup.

| | Owner | Manager | Staff |
| :--- | :---: | :---: | :---: |
| My calls | yes | yes | yes |
| Add, change and remove staff | yes | yes | no |
| Activity, conversations, insights, log | yes | yes | no |
| Managers and owners | yes | no | no |
| Language, downloads, backups, deleting a conversation | yes | no | no |

- **Someone leaves:** remove them on Team. Their open dashboard closes at once, and their phone stops ringing.
- **A phone or laptop is lost:** open the person and press **Sign out everywhere**.
- **Forgotten password:** they press **I forgot my password** when email is set up. Otherwise a manager makes a **New password link**. An owner who is locked out runs `npm start -- --owner-link` on the laptop.
- After you have an owner, the team lives in the app. The people in the settings file are no longer read, only the steps.
- Passwords only work over https or on the laptop itself, never over plain http on the Wi-Fi.

### The log

**Log** shows who did what: sign-ins and failed ones, changes to the team, downloads, who opened which conversation, and what happened to each customer request. Nobody can change or delete lines in the app. They are kept for 12 months, internet addresses for 90 days. Someone with access to the laptop's files could still change the database itself.

### Backups

A full copy is made every day in `data/backups`, and the last 14 are kept. They are on the same laptop, so also download one now and then and keep it somewhere safe. Each holds all customer data.

To go back to one, stop liveConnect and run:

```
npm run restore -- data/backups/liveconnect-2027-01-02T09-00-00.db
```

What you had before is kept next to it. A conversation you deleted stays in older backups until they are replaced, at most 14 days.

### Email

Invitations, new passwords, follow-ups and escalations all go out from one address, set in `.env`. See [People who cannot be rung](#people-who-cannot-be-rung) for the steps. Then press **Send me a test email** under Settings and data.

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
- `waitSeconds` (at the top of the file): how long everyone keeps ringing in total before the customer is told that nobody answered. The demo uses 240, which is 4 minutes.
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

## Alerts on phones

Staff can put liveConnect on their phone's home screen. Their phone then rings when someone needs help, even with the app closed. It is free and there is no app store.

1. Start with a public address: `npm start -- --online`. A phone will not install the app from a Wi-Fi address.
2. On the admin page, press **Connect my phone** and scan the code.
3. iPhone (iOS 16.4 or newer): tap Share, then **Add to Home Screen**, and open liveConnect from there. Android: just continue in the browser.
4. Type the six digit code and turn on the availability switch. The same tap asks to allow alerts. If alerts are off, a red reminder stays at the top of the app.
5. Press **Send me a test** and lock the phone.

The phone rings every 4 seconds until someone accepts. It also stops when you decline or switch off, when the customer leaves, or when the last step runs out of time. An open dashboard keeps sounding too. When someone accepts or holds the request, everyone else who was asked sees who picked it up, and the ringing alert on their phone changes to that.

**A free alert cannot ring through silent mode.** Only an app from the App Store or a real phone call can.

**The address must stay the same.** The app and its alerts belong to one address. Without the setup below, `--online` uses a Cloudflare test link: it changes at every start, so the app must be added again, and since December 2026 new links can take [2 to 14 minutes or more](https://github.com/cloudflare/cloudflared/issues/1835) to work.

### A free address that never changes (do this once)

1. Install [Tailscale](https://tailscale.com/download) on the laptop and sign in.
2. Run `npm start -- --online`. liveConnect notices Tailscale and uses it by itself.
3. The first time, the terminal shows a page to open. Allow public links there. The very first link can take up to 10 minutes.

After that every start gives the same address. Phones and customers do not need Tailscale. The laptop must stay on, so a real business needs a proper server. If you have another permanent address, use `npm start -- --url https://...`.

## Languages

The first time someone opens the admin page, liveConnect asks **Which language does your company work in?** That choice is saved, and from then on everything is in that language: the staff pages, the customer page, phone alerts, emails, Slack messages and the button on the website. You can change it later under **Settings and data**.

- **Everyone can switch for themselves.** The language menu at the top of every page changes it for that person only. It is remembered in that browser.
- **Guests from many countries?** Tick the box when you choose the language. The customer page then opens in the language of each customer's own phone.
- **Complete languages:** English, Turkish, Spanish, Russian, Indonesian, French, German, Chinese (simplified) and Swahili. Other languages in the menu work for translation and captions in a call, and the screens stay in English.
- The words are written ahead of time in `public/words/*.json`, one file per language: `"English text": "translated text"`. Change a line there to change it in the app. To add a language, copy a file, translate it and add its code to `COMPLETE` in `public/languages.js`. A test checks that no text is missing.
- Your own topics, team names and labels come from the settings file. Write them in your own language there. You can also set `"language": "tr"` and `"guests": "auto"` in that file and skip the question.

### Live translation in a call

If the two people use different languages, the chat, the captions and what the customer wrote in the form are translated both ways. The original stays visible underneath.

- One person must be on a computer with Chrome (138 or newer) or Edge. That computer translates for both, so a phone works on the other side.
- The first time, press **Translate** in the bar at the top. The browser downloads the two languages, which can take a while and needs free disk space.
- It is free and the text is translated on that computer, not sent to a translation company.
- Chrome cannot translate Swahili at the moment. Edge knows more languages.

## A real face on the website

On My calls, press the round **+** next to "You are available" and choose a photo. The button on the company's website then shows that photo and "Amina is online now", only while that person is signed in, available and not in a call. The first available person with a photo is shown.

It is each person's own choice, and **Remove my photo** takes it away at once. The photo is cut to a small square in the browser, which also removes the hidden location details phones add.

## Strict networks

Chat always works, because it goes through your server. Voice and video go straight from one browser to the other, and some networks refuse that: mobile networks, offices, hotels, and often two people in different countries. Then both sides read that their networks cannot reach each other. A **relay** fixes it: a server both can reach, which passes the encrypted sound and picture on.

With a free Cloudflare account:

1. Sign in at `dash.cloudflare.com`, open **Realtime**, then **TURN**, and create a TURN key.
2. Put the two values it shows in `.env`: `CLOUDFLARE_TURN_ID` and `CLOUDFLARE_TURN_TOKEN`. Never send the token to anyone.
3. Restart liveConnect. **Calls work on strict networks** on the Overview is then done.

The first 1,000 GB each month are free, then it is $0.05 per GB (checked January 2027). Only calls that cannot connect directly use it. For another provider, set `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL` instead.

## Hold for me: a personal line

When someone is busy they press **Hold for me** on a waiting request. The ringing stops for everyone, and that customer is now their responsibility. This also works during a call: a small bar shows who is waiting. The customer reads "Amina will be with you soon" and their place in line.

After the call, **Your line** shows who is next, oldest first, with **Start** and **Put back**. If somebody is forgotten, the phone reminds the holder every 2 minutes. If the holder goes away, or cannot be reached for a minute, their whole line rings for everyone again, so nobody is lost.

## Escalate: quietly ask someone else for help

### 1. Add your people once

The first time you open the admin page it asks for the language, and then **Who works with you?** Add everyone with a name and a role, such as "Eva, Engineer". You can come back any time with **People and roles**.

**When should they ring?** has two kinds of answers:

- **Only when a colleague asks:** for specialists. They never get customers directly.
- **One of your teams:** they also answer customers, in that team's turn.

Each person then signs in once and connects their phone, as described in [Alerts on phones](#alerts-on-phones), and switches to available.

### 2. Pick someone during a call

Press **Escalate**, write a short private note and tick one or more people. Their phones and open dashboards ring just like when a customer calls, and show your name and the topic. The note only appears after they open the app.

Everyone you picked can also read the conversation so far, before they decide. New messages and captions keep appearing, so the right person can jump in. It disappears when someone else joins or you stop asking. People who only got an email link see the chat after they press Join.

The first one to press **Join** gets it. It stops ringing for the others, who see who picked it up. The winner waits outside the call, reading the note and the chat so far. When you press **Hand over**, the customer moves to them and sees "Eva has joined and will help you from here."

**The list is a queue.** People who can ring now come first, and whoever was picked last goes to the back, so the same engineer is not asked every time.

### The note can write itself

On a computer with Chrome, the note is written from the chat when you press **Escalate**: the problem, what was tried and where it stands. Read it and correct it, then choose who to ring. Nothing is sent until you do, and if you start typing, your own words stay.

- It is free and needs no key. A small AI model inside Chrome does the work, so the chat is not sent to an AI company.
- The first time, press **Write it for me**. Chrome downloads the model once. It needs about 22 GB of free disk space, and either a graphics card with more than 4 GB of memory or 16 GB of RAM.
- It only knows what is in the chat, so spoken words count when live captions are on.
- It works when the app is in English, Spanish, French or German. On phones and other computers the line does not appear, and you write the note yourself.
- It can make mistakes. That is why a person always checks it.

### People who cannot be rung

Someone who is switched off or has no phone connected gets an email with a private link, if you gave their address and set up email below. Without that, the list shows **Copy link** for that one person.

A settings file can hold a starting list. After the first start, the admin page decides.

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
- **Neither:** people in the list still ring on their phones.

Specialists outside your Wi-Fi need `--online`, because the links use the same address as the customer link.

## Sharing a screen or a video with sound

Press **Share** and choose what to show. To let the other person hear it too, switch on the audio option in the window the browser opens. The bar at the top then says "You are sharing your screen with sound".

- **A Chrome tab** has sound on every computer. This is the best way to play a recorded video: drag the file into a new tab and share that tab.
- **The entire screen** has sound in Chrome and Edge on Windows, and on a Mac with macOS 14.2 and Chrome 141 or newer.
- **Firefox and Safari** share the picture only.

If the other person hears their own voice come back, share the tab instead of the entire screen. Phones can watch and listen, but cannot share their screen.

## Terms and live captions

Customers see the terms first and press **I agree, continue** to reach the form. The text is in `public/help.html`. When you change it, also change the date in `TERMS` in `server/app.js`, because every request saves which version the customer agreed to. Have a lawyer read the terms before real use.

During a call, what both people say appears as text, with the right name, on screen and in the chat. The three-dot menu at the top turns it off or on. The same menu shows which languages the captions expect, or that both microphones are off. If the browser's speech service goes quiet, liveConnect starts it again and says in the chat what is wrong. That choice is not there when nobody in the call can write captions.

- One person must be on a **computer with Chrome or Edge**, version 135 or newer. That computer writes down both voices, so a person on a phone sees captions too. With two phones there are no captions.
- Each voice is written down in the language that person chose in the language menu.
- It is free, but the sound goes to Google or Microsoft to be turned into text.

## Blocking someone

In a call, open the three-dot menu at the top and press **Block this person**. It is kept away from **End** on purpose, and asks once more first. The call ends. That browser cannot start a request for 30 days, and anything else it had waiting stops. The person is not told.

Everyone on a hotel's Wi-Fi shares one internet address, so blocking by address could lock out every guest. That is why it is a separate checkbox and lasts only 1 hour.

The Activity page lists who is blocked, by whom and until when, with **Unblock**. It also shows the internet address of every request, for reporting serious abuse. Addresses are deleted after 90 days.

A determined person can get around a device block with a private window or another phone. An address shows which connection was used, not who the person is.

## Follow-ups: keep me posted, schedule a call

Some problems take longer than one call. When you end a call, choose **It needs more time**. The customer's screen then offers two things. It also appears after other calls, and when nobody could answer. Leaving an email is always their choice.

- **Keep me posted:** they leave an email. It appears under **Follow-ups** on My calls of the person who took the call. Write a short note and press **Send**. The email holds your note and a link. The link opens a page with your photo, your note and two buttons: **It works, thank you** and **Still not fixed, talk to Amina**. The first one marks the request as solved.
- **Schedule a call:** they choose a time and get a link by email. The call stands in your Follow-ups, and five minutes before, your dashboard and your phone tell you. Press **Call now** to email them that you are ready.

Whoever opens a link rings for the person they already know. After one minute without an answer, or if that person is away, it rings for everyone. They do not have to explain anything again.

Customers only get emails they asked for: the booked time, your news, or your invitation. Everything is in their language and their time zone. Email addresses are deleted 30 days after the follow-up is closed, or after 90 days if nobody ever answered it.

The emails need the same setup as escalation emails below. Without it, press **Copy link** and write to them yourself. Links only work outside your Wi-Fi when liveConnect runs with a public address, and the free address changes at every restart unless you use Tailscale, so older links stop working.

## Activity: which rings were slow or missed

**Activity** in the menu is for the owner or manager. It never makes a sound. It shows who is waiting right now, how long every ring took, who answered, who it rang for without an answer, and totals per person. A ring that waits 40 seconds or more is marked in red. Change `slowSeconds` in the settings file to use another limit. Customer names and messages are not shown.

It is for managers and owners. In the demo it uses the PIN and only opens on the laptop or its Wi-Fi.

## Insights: what your conversations tell you

Press **Conversations** to read and search them, or **Insights** to see what they show together. Both are in the menu. In the demo it only opens on the laptop itself. Press **See an example** to look at a made-up hotel first.

- **All conversations.** Every one with its date, time and part of the day. Search what was said, or filter by date. Press one to read it word for word. Only typed messages and live captions are saved, so without captions the spoken words are missing.
- **Graphs.** Conversations per day, weekday against time of day, topics, and what people mention. Press any bar or square to read the conversations behind it.
- **Worth knowing.** Patterns nobody asked for: something that peaks on one weekday, is new this month, often ends unsolved, has no topic of its own, or was marked solved while the customer came back. This is counting, not AI. Each one is compared with what chance alone would give, and leads to the real conversations.
- **What the AI noticed.** On a computer that can run the free AI in Chrome, press **Read them now**. It reads each conversation once and notes the problem, the cause, the mood and what the customer wished for. Then it looks for what several have in common. Every finding must point to at least two real conversations. It can still be wrong, so read them.

Patterns need volume. Below 10 conversations there are none, and with a few dozen only strong ones show up.

Conversations from before this version were deleted as promised at the time, so they show only the topic and the form. Everything is deleted after 12 months.

## How it works under the hood

| File | Job |
| :--- | :--- |
| `server/desk.js` | The rules: who can be asked, who wins, when to climb the chain |
| `server/hub.js` | Live connections. Passes chat and call setup between the two people in a session |
| `server/activity.js`, `public/activity.*` | The owner's overview of rings, read from the event history |
| `server/tailscale.js`, `server/tunnel.js` | The two ways to get a public address |
| `server/reach.js` | Waits until a new public link really works before showing it |
| `server/push.js`, `public/sw.js` | Alerts on phones: sending them, and showing them on the phone |
| `server/later.js` | Follow-ups: promises after a call and the customer's link |
| `server/accounts.js` | Sign-in, passwords, roles and one-time links |
| `server/records.js`, `server/restore.js` | The log, downloads and backups, and putting a backup back |
| `public/nav.js` | The one menu that managers and owners see on every page |
| `public/manage.*`, `public/welcome.*` | The Manage page, and choosing a password |
| `server/insights.js` | Counts, compares and finds patterns in saved conversations |
| `server/example.js` | The made-up hotel for the example |
| `public/summary.js` | Everything the AI inside Chrome does: escalation notes, reading conversations |
| `server/notify.js` | Sends escalation links by email and Slack |
| `server/db.js` | Tables (SQLite, built into Node) and staff keys |
| `server/app.js` | Serves pages and the small API |
| `server/safety.js` | Card number hiding, rate limits, visitor address |
| `public/captions.js` | Live captions: listens to each voice separately and restarts after a silence |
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
- **No call collisions.** Staff always offer and customers always answer. Four empty lanes (mic, camera, screen, screen sound) are agreed at the start, and `replaceTrack()` fills them later.
- **Two specialists press Join together.** The same trick as Accept: one `UPDATE ... WHERE state = 'open'`, so only one can win.
- **Phone alerts use web push.** Each browser gives us a private delivery address run by Apple, Google or Mozilla. The message is encrypted so only that phone can read it, and it holds only the topic, because alerts show on a locked screen. If the app was removed, the service says so and we forget that phone.
- **A phone is not a person.** When only phones can be reached, customers read "we can alert someone on their phone", not "a person is available now".
- **Opening an invite does not use it up.** Mail programs open links by themselves to scan them, so joining needs a press.
- **The note stays private.** The server never sends it, or the list of people, to the customer. Emails and Slack leave out the customer's name.
- **Handing over is one change in the database.** The request gets a new owner, so the old one is out at once. The two browsers then set up a new direct call.
- **Staff cannot reach other sessions.** The server looks up which session belongs to a person. The browser never names it.
