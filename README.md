# liveConnect

**Press one button and reach a real person. If the first person does not answer, liveConnect keeps asking the next one until somebody does.**

A customer opens a page or scans a QR code. No app, no account. The request rings the company's team, on their laptops and on their phones. Whoever accepts first joins by chat, voice, video or screen sharing.

It is made for any company whose customers sometimes need a human right now: hotels first, then software support teams.

> Status: ready for a first pilot. Create your owner account before real customers use it, and read the [Limits](#limits).

## The problem

A customer has a problem at midnight. The front desk is busy, the phone rings and nobody picks up. The customer cannot tell if anyone is coming, and the manager never finds out it happened.

liveConnect fixes three things:

1. **Someone else is asked** when the first person does not answer.
2. **The customer always knows** who is being asked and where they are in line.
3. **The owner can see** every ring, how long it took and who missed it.

## How it works

```mermaid
flowchart TD
    A([Customer asks for help]) --> B[Support team rings]
    B -->|no answer in 20 s| C[Senior support rings too]
    C -->|no answer| D[On-call support rings too]
    D -->|no answer| E[Team lead rings too]
    B & C & D & E -->|first to accept| F([Chat, voice, video, screen])
    E -->|nobody after 4 minutes| G[Customer is told honestly and can try again]
    G --> B
```

Every company writes its own chain: any names, any number of steps, any waiting times. Earlier people keep ringing, so the fastest one always wins.

### When you are busy: Hold for me

```mermaid
sequenceDiagram
    actor C as Customer
    participant L as liveConnect
    actor A as Amina, in a call
    actor T as Rest of the team
    C->>L: I need help
    L->>T: Ring, ring
    L-->>A: 1 waiting (silent)
    A->>L: Hold for me
    L->>T: Stop ringing
    L->>C: Amina will be with you soon. You are next in line.
    Note over A: Finishes her call
    A->>L: Start
    L->>C: Connected to Amina
```

If Amina goes away, her whole line rings for everyone again, so nobody is forgotten.

### When you cannot solve it: Escalate

```mermaid
sequenceDiagram
    actor C as Customer
    actor S as Staff
    participant L as liveConnect
    actor X as Colleagues you picked
    C->>S: In a call
    S->>L: Private note and who to ask
    L->>X: Their phones ring, like for a customer
    X->>L: The first one to press Join gets it, the rest stop ringing
    L-->>S: Eva is ready
    S->>L: Hand over
    L->>C: Eva has joined and will help you from here
    Note over C,X: The chat continues. The customer never sees the note.
```

Everyone is added once on the Team page, with a name and a role. The list works like a queue: whoever was picked last goes to the back.

## What it can do

**For customers**

- Works in the browser, on any phone
- Chat, voice, video, and screen or video sharing with sound from a computer
- Sees who is being asked and their place in line
- Live captions, with an off switch
- **Keep me posted** or **Schedule a call** when the problem needs more time

**For staff**

- The phone rings until someone accepts, even with the app closed
- Accept, Decline or Hold for me
- Escalate to a colleague with a private note
- Follow-ups they still owe a customer
- Installs on the home screen, no app store

**For managers and owners**, one menu on every page:

| Menu | What it is for |
| :--- | :--- |
| My calls | Answer customers. This is the only page staff see |
| Overview | Today in numbers, and what to do before you launch |
| Activity | Every ring: who answered, who missed it, how long it took |
| Conversations | Read and search what was said |
| Insights | What the conversations show together |
| Team | Add people, choose their role, remove them |
| Log | Who signed in, changed or read something |
| Settings and data | Company language, downloads, backups, email test |

**In your company's own language.** The person who sets liveConnect up picks the language, and the whole app is in it: English, Turkish, Spanish, Russian, Indonesian, French, German, Chinese or Swahili. Anyone can still switch for themselves, and calls between two languages are translated live.

**A real face on your website.** Staff can show their photo, so visitors see "Amina is online now" and tap to talk.

## Try it

You need [Node.js](https://nodejs.org) 22.13 or newer.

```bash
git clone https://github.com/William-franklyn/liveConnect.git
cd liveConnect
npm install
npm start
```

1. Open the **ADMIN** link from the terminal. The PIN is `0000` until you create your owner account. Choose a name and switch on **available**.
2. Scan the QR code with your phone and ask for help.
3. Press **Accept** on the laptop. You are connected.

To let people join from anywhere and to get alerts on phones, start with `npm start -- --online`. The [guide](docs/GUIDE.md) explains every option, phone alerts, email, Slack and how to write your own chain.

## How it is built

```mermaid
flowchart LR
    subgraph Browsers
        C[Customer page]
        S[Staff dashboard<br/>and phone app]
        O[Manage pages]
    end
    subgraph Server[Node.js server]
        H[hub.js<br/>live connections]
        D[desk.js<br/>the rules]
        DB[(SQLite)]
        P[push.js<br/>phone alerts]
        N[notify.js<br/>email and Slack]
    end
    C <-->|WebSocket| H
    S <-->|WebSocket| H
    H <--> D
    D <--> DB
    O -->|team, log, history| DB
    H --> P
    H --> N
    P -.->|Apple, Google, Mozilla| S
    C <==>|"voice and video, direct (WebRTC)"| S
```

- **The server introduces people, then steps aside.** Voice and video go straight from browser to browser, encrypted.
- **Two people cannot take the same customer.** Accepting is one atomic database update, so exactly one person wins.
- **A restart loses nothing.** Requests, lines and deadlines live in the database, not in timers.
- **It never pretends.** "A person is available now" only shows when someone is connected and free.

One request, from start to finish:

```mermaid
stateDiagram-v2
    [*] --> Ringing: customer asks
    Ringing --> InLine: Hold for me
    InLine --> Ringing: put back
    Ringing --> InCall: Accept
    InLine --> InCall: Start
    InCall --> Ringing: staff lost connection
    Ringing --> NobodyAnswered: time is up
    NobodyAnswered --> Ringing: Keep trying
    InCall --> [*]: finished
```

Made with plain JavaScript, Node.js, WebSockets, WebRTC, Web Push and SQLite. No frontend framework. The tests run with `npm test`.

## Privacy

- Customers agree to short, plain terms before they can ask for help. Every request saves which version.
- No sound or video is saved. The chat and the captions are saved as text for 12 months and then deleted automatically, together with the name and what was typed in the form. The terms say so. Only customers who agreed to those terms are saved, never earlier ones.
- Saved conversations are for managers and owners. Opening one is written in the log. An owner can delete any single one.
- For live captions, the browser sends the sound to Google (Chrome) or Microsoft (Edge). Anyone in the call can switch captions off, and staff cannot undo a customer's choice.
- Mic, camera and screen stay off until each person turns them on.
- Staff see only the topic and the waiting time until they accept.
- liveConnect never puts the customer's name in phone alerts, emails or Slack messages.
- Anything that looks like a card number is hidden.
- An email address for a follow-up is optional, used only for that, and deleted 30 days after it is closed.
- To stop abuse, the customer's internet address and a random cookie are saved for 90 days, then deleted automatically. The terms say so.
- The database also keeps the history of rings, without names or messages.

## Limits

- The demo PIN is `0000` and everyone can read it here. Create your owner account on `/manage` before real use: the PIN then stops working and everyone signs in with their own password. Passwords are stored only as a slow hash (scrypt).
- There is no two-step sign-in yet, and no outside security review has been done.
- Customer identity is not checked.
- One server runs one company at a time.
- The terms are a plain-language draft, not checked by a lawyer in any language.
- Live translation needs one person on a computer with Chrome 138 or newer, or Edge. It can make mistakes.
- Captions need one person in the call to be on a computer with Chrome or Edge 135 or newer. They can contain mistakes.
- Phones cannot share their screen from a browser, and alerts cannot ring through silent mode. Both need a real app.

## Next

- One system for many companies
- Two-step sign-in

## Credits

Built by William Mahunda. It started from [Hotspot Hangout](https://github.com/William-franklyn/hotspot-hangout) by William Mahunda and Mike Maeda, which provided the secure link, public tunnel and network helpers. The Onest typeface is under the SIL Open Font License and the city photos are CC0. MIT License.
