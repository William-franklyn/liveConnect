// call.js
// The private call: chat, microphone, camera and screen, both ways.
// Used by the customer page and the staff page.
//
// The staff browser always makes the WebRTC offer and the customer always
// answers, so the two can never offer at the same moment and collide. Three
// "lanes" (mic, camera, screen) are agreed once at the start, empty. Turning
// something on just drops a track into its lane with replaceTrack().

const LANES = ['mic', 'cam', 'screen'];
const $ = (id) => document.getElementById(id);

export class Call {
  constructor({ isStaff, send }) {
    this.isStaff = isStaff;
    this.send = send;
    this.tracks = { mic: null, cam: null, screen: null };
    this.pc = null;
    this.sid = null; // id of the current connection, so late messages from an old one are ignored
    this.early = []; // addresses that arrived before the description they belong to
    this.running = false;
    for (const lane of LANES) $(`btn-${lane}`).onclick = () => this.toggle(lane);
    if (!navigator.mediaDevices?.getDisplayMedia) $('btn-screen').hidden = true; // phones can't share
    $('chat-form').onsubmit = (e) => {
      e.preventDefault();
      const text = $('chat-input').value.trim();
      if (text) this.send({ type: 'chat', text });
      $('chat-input').value = '';
    };
    $('btn-unmute').onclick = () => { $('remote-audio').play(); $('btn-unmute').hidden = true; };
  }

  // Called on every state update, so it must do nothing when all is well.
  start(iceServers) {
    this.iceServers = iceServers;
    if (this.running) return;
    this.running = true;
    $('chat-log').replaceChildren();
    this.showRemote({});
    this.status('Connecting');
    this.send({ type: 'ready' });
  }

  // Our link to the server dropped and came back. The call itself usually
  // survives that, because it does not go through the server.
  relinked() {
    if (this.running && this.pc?.connectionState !== 'connected') this.send({ type: 'ready' });
  }

  stop() {
    this.running = false;
    for (const lane of LANES) { this.tracks[lane]?.stop(); this.tracks[lane] = null; }
    this.pc?.close();
    this.pc = null;
    this.sid = null;
    this.paint();
  }

  // ---------------- messages from the server ----------------
  async handle(msg) {
    if (!this.running) return;
    try {
      if (msg.type === 'chat') this.addChat(msg.text, msg.mine ? 'mine' : 'theirs');
      else if (msg.type === 'notice') this.addChat(msg.text, 'notice');
      else if (msg.type === 'media') this.showRemote(msg);
      else if (msg.type === 'peer_ready') {
        if (this.isStaff) await this.offer();
        else this.send({ type: 'ready' });
        this.tellMedia();
      } else if (msg.type === 'signal') await this.signal(msg.data);
    } catch (err) {
      console.warn('[call]', err);
    }
  }

  async offer() {
    this.open(crypto.randomUUID());
    const pc = this.pc;
    for (const kind of ['audio', 'video', 'video']) pc.addTransceiver(kind, { direction: 'sendrecv' });
    await this.fillLanes(pc);
    await pc.setLocalDescription();
    if (pc === this.pc) this.send({ type: 'signal', data: { sid: this.sid, description: pc.localDescription } });
  }

  async signal({ sid, description, candidate }) {
    if (description?.type === 'offer') {
      if (this.isStaff) return;
      const early = this.early.filter((e) => e.sid === sid);
      this.open(sid);
      this.early = early;
      const pc = this.pc;
      await pc.setRemoteDescription(description);
      for (const t of pc.getTransceivers()) t.direction = 'sendrecv';
      await this.fillLanes(pc);
      await pc.setLocalDescription();
      if (pc !== this.pc) return;
      this.send({ type: 'signal', data: { sid, description: pc.localDescription } });
      await this.useEarly();
    } else if (description && sid === this.sid) {
      await this.pc.setRemoteDescription(description);
      await this.useEarly();
    } else if (candidate) {
      if (sid === this.sid && this.pc.remoteDescription) await this.pc.addIceCandidate(candidate);
      else this.early.push({ sid, candidate });
    }
  }

  async useEarly() {
    const list = this.early.filter((e) => e.sid === this.sid);
    this.early = [];
    for (const { candidate } of list) await this.pc.addIceCandidate(candidate);
  }

  open(sid) {
    this.pc?.close();
    this.sid = sid;
    this.early = [];
    const pc = (this.pc = new RTCPeerConnection({ iceServers: this.iceServers }));
    pc.onicecandidate = (e) => { if (e.candidate) this.send({ type: 'signal', data: { sid, candidate: e.candidate } }); };
    pc.ontrack = (e) => {
      const el = [$('remote-audio'), $('remote-cam'), $('remote-screen')][pc.getTransceivers().indexOf(e.transceiver)];
      el.srcObject = new MediaStream([e.track]);
      el.play().catch(() => { if (el.id === 'remote-audio') $('btn-unmute').hidden = false; });
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === 'connected') { this.status('Connected'); this.tellMedia(); }
      if (pc.connectionState === 'disconnected') this.status('Connection is weak, trying to recover');
      if (pc.connectionState === 'failed') {
        this.status('Voice and video could not connect. Chat still works. Trying again');
        if (!this.isStaff) setTimeout(() => { if (pc === this.pc && this.running) this.send({ type: 'ready' }); }, 3000);
      }
    };
  }

  fillLanes(pc) {
    const lanes = pc.getTransceivers();
    return Promise.all(LANES.map((lane, i) => this.tracks[lane] && lanes[i].sender.replaceTrack(this.tracks[lane])));
  }

  // ---------------- my microphone, camera and screen ----------------
  async toggle(lane) {
    if (this.tracks[lane]) return this.setTrack(lane, null);
    try {
      const md = navigator.mediaDevices;
      if (!md) throw Object.assign(new Error(), { name: 'Insecure' });
      const stream = lane === 'screen' ? await md.getDisplayMedia({ video: true })
        : await md.getUserMedia(lane === 'mic' ? { audio: { echoCancellation: true, noiseSuppression: true } } : { video: { width: { ideal: 640 } } });
      const [track] = stream.getTracks();
      if (!this.running) return track.stop(); // the call ended while the browser was asking
      track.onended = () => { if (this.tracks[lane] === track) this.setTrack(lane, null); }; // "Stop sharing" in the browser bar
      await this.setTrack(lane, track);
    } catch (err) {
      const why = {
        NotAllowedError: 'Permission was not given, so nothing was shared.',
        NotFoundError: 'No device was found for that.',
        Insecure: 'Your browser needs the secure (https) link for this. Chat still works.',
      };
      this.addChat(why[err.name] || 'That could not be turned on.', 'notice');
    }
  }

  async setTrack(lane, track) {
    this.tracks[lane]?.stop();
    this.tracks[lane] = track;
    const sender = this.pc?.getTransceivers()[LANES.indexOf(lane)]?.sender;
    if (sender) await sender.replaceTrack(track);
    this.tellMedia();
    this.paint();
  }

  tellMedia() {
    this.send({ type: 'media', mic: !!this.tracks.mic, cam: !!this.tracks.cam, screen: !!this.tracks.screen });
  }

  // ---------------- drawing ----------------
  paint() {
    const words = { mic: ['Turn on mic', 'Mute'], cam: ['Turn on camera', 'Turn off camera'], screen: ['Share screen', 'Stop sharing'] };
    for (const lane of LANES) {
      $(`btn-${lane}`).textContent = words[lane][this.tracks[lane] ? 1 : 0];
      $(`btn-${lane}`).classList.toggle('on', !!this.tracks[lane]);
    }
    $('sharing').hidden = !this.tracks.screen;
    $('local-cam').hidden = !this.tracks.cam;
    $('local-cam').srcObject = this.tracks.cam ? new MediaStream([this.tracks.cam]) : null;
  }
  showRemote({ mic = false, cam = false, screen = false }) {
    $('remote-cam').hidden = !cam;
    $('remote-screen').hidden = !screen;
    $('remote-mic').textContent = mic ? 'Their mic is on' : 'Their mic is off';
  }
  status(text) { $('call-status').textContent = text; }
  addChat(text, who) {
    const p = document.createElement('p');
    p.className = who;
    p.textContent = text; // textContent, never innerHTML: chat can't inject code
    $('chat-log').append(p);
    p.scrollIntoView({ block: 'nearest' });
  }
}

// One WebSocket that signs in, reconnects by itself, and stops when told to.
export function connect(hello, { onMessage, onLink, onRelink, onDenied }) {
  let ws;
  let tries = 0;
  let stopped = false;
  let dropped = false;
  const open = () => {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    ws.onopen = () => ws.send(JSON.stringify(hello));
    ws.onmessage = (e) => {
      tries = 0;
      onLink(true);
      onMessage(JSON.parse(e.data));
      if (dropped) { dropped = false; onRelink(); }
    };
    ws.onclose = (e) => {
      if (stopped) return;
      dropped = true;
      onLink(false);
      if (e.code === 4001 || e.code === 4003) return onDenied(e.code);
      setTimeout(open, Math.min(8000, 500 * 2 ** tries++));
    };
  };
  open();
  return {
    send: (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); },
    close: () => { stopped = true; ws.close(); },
  };
}
