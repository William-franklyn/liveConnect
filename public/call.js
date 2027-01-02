// call.js
// The private call: chat, microphone, camera and screen, both ways.
// Used by the customer page and the staff page.
//
// The staff browser always makes the WebRTC offer and the customer always
// answers, so the two can never offer at the same moment and collide. Four
// "lanes" (mic, camera, screen, the screen's sound) are agreed once at the start, empty. Turning
// something on just drops a track into its lane with replaceTrack().

import { Captioner, canCaption } from '/captions.js';
import { currentLanguage, mountPickers, t } from '/i18n.js';
import { language } from '/languages.js';
import { Interpreter, canTranslate } from '/translate.js';

const LANES = ['mic', 'cam', 'screen', 'sound'];
const KINDS = ['audio', 'video', 'video', 'audio'];
const BUTTONS = ['mic', 'cam', 'screen']; // sound comes and goes with the screen
const $ = (id) => document.getElementById(id);

// Opens on "Entire screen" and offers its sound. Voices from this call are left
// out where the browser can do that, or the other person would hear themselves.
const SCREEN = {
  video: { displaySurface: 'monitor' },
  audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true },
  systemAudio: 'include', windowAudio: 'system',
};

const WHY_NOT = {
  network: 'The browser cannot reach its speech service.',
  aborted: 'Another window may be using the speech service.',
  'not-allowed': 'The browser did not allow it.', 'service-not-allowed': 'The browser did not allow it.',
  'language-not-supported': 'The speech service does not know this language.',
};

// Links opened inside Instagram, Facebook and similar apps use a small browser
// that often has no microphone or camera.
const INSIDE_APP = /FBAN|FBAV|Instagram|WhatsApp|Line\/|MicroMessenger|TikTok|musical_ly|Snapchat|LinkedInApp|; wv\)/.test(navigator.userAgent);
const WRONG_BROWSER = 'This app’s built-in browser cannot use your microphone or camera. Open the same link in Chrome or Safari. Chat still works.';

export class Call {
  constructor({ isStaff, send }) {
    this.isStaff = isStaff;
    this.send = send;
    this.tracks = { mic: null, cam: null, screen: null, sound: null };
    this.pc = null;
    this.sid = null; // id of the current connection, so late messages from an old one are ignored
    this.early = []; // addresses that arrived before the description they belong to
    this.running = false;
    $('call').innerHTML = VIEW; // fixed text from this file, nothing a person typed
    for (const lane of BUTTONS) $(`btn-${lane}`).onclick = () => this.toggle(lane);
    if (!navigator.mediaDevices?.getDisplayMedia) $('btn-screen').hidden = true; // phones can't share
    $('stop-sharing').onclick = () => this.setTrack('screen', null);
    $('btn-unmute').onclick = () => { $('remote-audio').play(); $('remote-sound').play().catch(() => {}); $('btn-unmute').hidden = true; };

    $('btn-chat').onclick = () => this.openChat(!this.chatOpen);
    $('chat-peek').onclick = () => this.openChat(true);
    $('chat-close').onclick = () => this.openChat(false);
    $('chat-form').onsubmit = (e) => {
      e.preventDefault();
      const text = $('chat-input').value.trim();
      if (text) this.send({ type: 'chat', text });
      $('chat-input').value = '';
    };

    this.captioner = new Captioner({
      onText: (c) => this.send({ type: 'caption', ...c }),
      // Tell the server, so the other computer takes over if there is one.
      onFail: (why) => { this.able = false; this.captionsFailed = true; this.send({ type: 'able', caption: false }); this.addChat(`Live captions stopped. ${WHY_NOT[why] || 'The speech service gave up.'} You can turn them on again in the menu at the top.`, 'notice'); },
      onQuiet: () => this.addChat('Captions hear a voice but get no words. Check that both of you chose the language you speak.', 'notice'),
    });
    this.able = canCaption();
    this.translates = canTranslate();
    this.interpreter = new Interpreter((state, percent) => this.translationState(state, percent));
    this.words = new Map(); // message id -> what is on the screen for it
    mountPickers($('call'));
    addEventListener('language', (e) => { if (this.running) this.send({ type: 'language', code: e.detail }); });
    $('lang-go').onclick = () => this.interpreter.prepare(this.languages.mine, this.languages.theirs, { tapped: true });
    document.addEventListener('click', (e) => { if (!$('more').contains(e.target)) $('more').open = false; });
    $('btn-cc').onclick = () => {
      $('more').open = false;
      const c = this.captions;
      if (this.captionsFailed) { // try once more
        this.able = true;
        this.captionsFailed = false;
        return this.sayAbilities();
      }
      if (!c?.possible) return this.addChat('Live captions need one of you to be on a computer with Chrome or Edge.', 'notice');
      if (this.isStaff && c.offByCustomer) return this.addChat('The customer switched captions off.', 'notice');
      this.send({ type: 'captions', on: !c.on });
    };
    this.maximizing();
    for (const id of ['remote-cam', 'remote-screen', 'local-cam']) $(id).onresize = () => this.layout();
    new ResizeObserver(() => this.layout()).observe($('stage'));
    // Keep the newest message in view when the keyboard squeezes the chat.
    new ResizeObserver(() => ($('chat-scroll').scrollTop = $('chat-scroll').scrollHeight)).observe($('chat-scroll'));
    this.followKeyboard();
    setInterval(() => this.clock(), 1000);
  }

  // Any picture can fill the whole screen: theirs, yours or a shared screen.
  // Tap it once more to zoom in on that spot, then drag to look around.
  maximizing() {
    for (const tile of document.querySelectorAll('.tile')) {
      tile.querySelector('.max-btn').onclick = () => this.maximize(tile.classList.contains('max') ? null : tile);
      tile.querySelector('.pan').onclick = (e) => {
        if (!tile.classList.contains('max')) return;
        const pan = e.currentTarget;
        const x = (e.clientX + pan.scrollLeft) / pan.scrollWidth, y = (e.clientY + pan.scrollTop) / pan.scrollHeight;
        if (!tile.classList.toggle('zoom')) return;
        pan.scrollLeft = x * pan.scrollWidth - pan.clientWidth / 2; // keep the tapped spot in the middle
        pan.scrollTop = y * pan.scrollHeight - pan.clientHeight / 2;
      };
    }
    // Leaving with the Escape key or the phone's back gesture must work too.
    document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) this.maximize(null); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.maximize(null); });
  }
  maximize(tile) {
    for (const t of document.querySelectorAll('.tile')) {
      const on = t === tile;
      t.classList.toggle('max', on);
      if (!on) t.classList.remove('zoom');
      setIcon(t.querySelector('.max-btn'), on ? 'close' : 'full');
      t.querySelector('.max-btn').setAttribute('aria-label', on ? 'Close full screen' : 'Full screen');
    }
    $('call').classList.toggle('has-max', !!tile);
    // Also hide the browser's own bars where that is allowed. iPhone does not
    // allow it, but the picture still fills the whole page.
    if (tile && !document.fullscreenElement) $('call').requestFullscreen?.().catch(() => {});
    if (!tile && document.fullscreenElement) document.exitFullscreen();
  }

  // A phone keyboard does two things: it shrinks the part of the page you can
  // see, and on iPhone it also slides that part down the page. The call screen
  // has to follow both the height and the slide. Following only the height left
  // the message box above the visible part, with bare background below it.
  followKeyboard() {
    const view = window.visualViewport;
    const root = document.documentElement;
    const fit = () => {
      if (view && view.scale > 1.01) return; // the person zoomed in, leave it alone
      const height = view?.height ?? innerHeight;
      root.style.setProperty('--app-h', `${height}px`);
      root.style.setProperty('--app-top', `${view?.offsetTop ?? 0}px`);
      $('call').classList.toggle('keyboard', innerHeight - height > 120);
      $('call').classList.toggle('short', height < 360);
    };
    view?.addEventListener('resize', fit);
    view?.addEventListener('scroll', fit);
    window.addEventListener('resize', fit);
    fit();

    // Some phones report the final size late, so check again while it animates.
    const settle = () => { for (const ms of [50, 150, 300, 500, 800]) setTimeout(fit, ms); };
    $('chat-input').addEventListener('focus', settle);
    $('chat-input').addEventListener('blur', settle);

    // Tapping Send must not close the keyboard between two messages.
    $('chat-form').querySelector('button').addEventListener('pointerdown', (e) => e.preventDefault());

    // A finger on the video or the header must not drag the whole call away.
    // Only a chat that is long enough to scroll may scroll.
    $('call').addEventListener('touchmove', (e) => {
      if (e.touches.length > 1) return;
      // Never touch buttons: a finger that moves a little must still count as a tap.
      if (e.target.closest('button, input, .zoom')) return;
      const chat = $('chat-scroll');
      if (chat.contains(e.target) && chat.scrollHeight > chat.clientHeight) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
  }

  // The brand goes at the top. The person's name goes on their own picture.
  setPeer(brand, name, online) {
    $('brand').textContent = brand;
    $('avatar').textContent = initials(t(name));
    $('remote-label').textContent = name;
    $('chat-empty').textContent = 'Messages are saved as text for up to 12 months. Never send card numbers or passwords.';
    this.peerOnline = online;
    this.showStatus();
  }

  // Called on every state update, so it must do nothing when all is well.
  start(iceServers) {
    this.iceServers = iceServers;
    if (this.running) return;
    this.running = true;
    document.body.classList.add('in-call');
    $('chat-log').replaceChildren();
    $('chat-empty').hidden = false;
    this.connectedAt = null;
    this.reached = false;
    this.lastFrom = null;
    this.unread = 0;
    this.openChat(matchMedia('(min-width: 900px)').matches);
    $('mic-hint').hidden = false;
    this.showRemote({});
    this.paint();
    this.status('Connecting');
    this.toldCaptions = this.toldLanguages = null;
    this.words.clear();
    this.remoteMic = false;
    if (this.captionsFailed) { this.able = true; this.captionsFailed = false; } // a new call, a new try
    this.sayAbilities();
    this.send({ type: 'ready' });
  }

  // Our link to the server dropped and came back. The call itself usually
  // survives that, because it does not go through the server.
  relinked() {
    if (this.running) this.sayAbilities();
    if (this.running && this.pc?.connectionState !== 'connected') this.send({ type: 'ready' });
  }

  stop() {
    this.running = false;
    clearTimeout(this.late);
    this.late = null;
    this.captions = this.languages = null;
    this.interpreter.stop();
    $('lang-bar').hidden = true;
    this.captioner.stopAll();
    for (const id of ['cap-me', 'cap-them']) $(id).hidden = true;
    this.maximize(null);
    document.body.classList.remove('in-call');
    for (const lane of LANES) { this.tracks[lane]?.stop(); this.tracks[lane] = null; }
    this.pc?.close();
    this.pc = null;
    this.sid = null;
    this.paint();
  }

  // The other person changed: someone else took over. My chat, microphone and
  // camera stay as they are, only the connection is made again.
  swap(name) {
    clearTimeout(this.late); // a new person, a new network
    this.late = null;
    this.reached = false;
    this.pc?.close();
    this.pc = null;
    this.sid = null;
    this.showRemote({});
    this.status('Connecting');
    this.addChat(`${name} has joined and will help you from here.`, 'notice');
    this.send({ type: 'ready' });
  }

  // ---------------- messages from the server ----------------
  async handle(msg) {
    if (!this.running) return;
    try {
      if (msg.type === 'chat') this.addChat(msg.text, msg.mine ? 'mine' : 'theirs', { id: msg.id });
      else if (msg.type === 'translation') this.showTranslation(msg.id, msg.text);
      else if (msg.type === 'caption') this.showCaption(msg);
      else if (msg.type === 'history') this.showHistory(msg.items);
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
    for (const kind of KINDS) pc.addTransceiver(kind, { direction: 'sendrecv' });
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
    // Two networks that refuse each other can stay on "Connecting" forever. Say
    // it once, and keep trying quietly.
    if (!this.reached) this.late ??= setTimeout(() => {
      this.status('Voice is retrying. Chat works');
      this.addChat('Your two networks cannot reach each other, so voice and video do not work in this call. Chat still works.', 'notice');
    }, 25_000);
    pc.onicecandidate = (e) => { if (e.candidate) this.send({ type: 'signal', data: { sid, candidate: e.candidate } }); };
    pc.ontrack = (e) => {
      const el = [$('remote-audio'), $('remote-cam'), $('remote-screen'), $('remote-sound')][pc.getTransceivers().indexOf(e.transceiver)];
      el.srcObject = new MediaStream([e.track]);
      if (el.id === 'remote-audio') { this.remoteVoice = e.track; this.feedCaptions(); }
      el.play().catch(() => { if (el.tagName === 'AUDIO') $('btn-unmute').hidden = false; });
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === 'connected') { clearTimeout(this.late); this.reached = true; this.connectedAt ??= Date.now(); this.status('Connected'); this.tellMedia(); }
      if (pc.connectionState === 'disconnected') this.status('Weak connection, recovering');
      if (pc.connectionState === 'failed') {
        this.status('Voice is retrying. Chat works');
        if (!this.isStaff) setTimeout(() => { if (pc === this.pc && this.running) this.send({ type: 'ready' }); }, 3000);
      }
    };
  }

  fillLanes(pc) {
    const lanes = pc.getTransceivers();
    return Promise.all(LANES.map((lane, i) => this.tracks[lane] && lanes[i]?.sender.replaceTrack(this.tracks[lane])));
  }

  // ---------------- my microphone, camera and screen ----------------
  async toggle(lane) {
    if (this.tracks[lane]) return this.setTrack(lane, null);
    if (this.asking) return; // one question at a time, so extra taps do not cancel the first
    this.asking = true;
    $(`btn-${lane}`).classList.add('busy'); // show at once that the tap counted
    try {
      const md = navigator.mediaDevices;
      if (!md) throw Object.assign(new Error(), { name: 'Insecure' });
      const stream = lane === 'screen' ? await md.getDisplayMedia(SCREEN)
        : await md.getUserMedia(lane === 'mic' ? { audio: { echoCancellation: true, noiseSuppression: true } } : { video: { width: { ideal: 640 } } });
      const [track] = lane === 'mic' ? stream.getAudioTracks() : stream.getVideoTracks();
      if (!this.running) return stream.getTracks().forEach((x) => x.stop()); // the call ended while the browser was asking
      track.onended = () => { if (this.tracks[lane] === track) this.setTrack(lane, null); }; // "Stop sharing" in the browser bar
      await this.setTrack(lane, track);
      if (lane === 'screen') await this.shareSound(stream.getAudioTracks()[0]);
    } catch (err) {
      const why = {
        NotAllowedError: lane === 'screen' ? 'Permission was not given, so nothing was shared.' : INSIDE_APP ? WRONG_BROWSER : 'Your browser blocked it. Press the icon beside the address, allow the microphone and camera, then try again.',
        NotReadableError: 'Another app is using it. Close that app and try again.',
        NotFoundError: 'No device was found for that.',
        Insecure: window.isSecureContext ? WRONG_BROWSER : 'Your browser needs the secure (https) link for this. Chat still works.',
      };
      this.addChat(why[err.name] || 'That could not be turned on.', 'notice');
    } finally {
      this.asking = false;
      $(`btn-${lane}`).classList.remove('busy');
    }
  }

  // The sound of a shared video. The person ticks a box for it in the browser's
  // own window, so when it is missing we say where that box is.
  async shareSound(track) {
    if (!track) return this.addChat('Your screen is shared without sound. For sound, share again and switch on the audio option in the window that opens. A Chrome tab works on every computer.', 'notice');
    track.contentHint = 'music'; // keep music and film sound as they are, not tuned for speech
    track.onended = () => { if (this.tracks.sound === track) this.setTrack('sound', null); };
    await this.setTrack('sound', track);
  }

  async setTrack(lane, track) {
    if (lane === 'screen' && this.tracks.sound) await this.setTrack('sound', null);
    this.tracks[lane]?.stop();
    this.tracks[lane] = track;
    const sender = this.pc?.getTransceivers()[LANES.indexOf(lane)]?.sender;
    if (sender) await sender.replaceTrack(track);
    this.tellMedia();
    this.paint();
    this.feedCaptions();
  }

  tellMedia() {
    this.send({ type: 'media', mic: !!this.tracks.mic, cam: !!this.tracks.cam, screen: !!this.tracks.screen });
  }

  // ---------------- drawing ----------------
  paint() {
    const words = { mic: ['Unmute', 'Mute'], cam: ['Start video', 'Stop video'], screen: ['Share', 'Stop'] };
    for (const lane of BUTTONS) {
      const on = !!this.tracks[lane];
      const b = $(`btn-${lane}`);
      b.classList.toggle('off', !on && lane !== 'screen');
      b.classList.toggle('on', on && lane === 'screen');
      b.querySelector('span').textContent = words[lane][on ? 1 : 0];
      if (lane !== 'screen') setIcon(b, on ? lane : `${lane}-off`);
    }
    if (this.tracks.mic) $('mic-hint').hidden = true;
    $('sharing').hidden = !this.tracks.screen;
    $('sharing-text').textContent = this.tracks.sound ? 'You are sharing your screen with sound' : 'You are sharing your screen';
    if (!this.tracks.cam && $('tile-self').classList.contains('max')) this.maximize(null);
    $('tile-self').hidden = !this.tracks.cam;
    $('local-cam').srcObject = this.tracks.cam ? new MediaStream([this.tracks.cam]) : null;
    this.layout();
  }
  sayAbilities() {
    this.send({ type: 'able', caption: this.able, translate: this.translates });
    this.send({ type: 'language', code: currentLanguage() });
  }

  // ---------------- translation ----------------
  // Called on every state update from the server.
  setLanguages(l) {
    this.languages = l;
    if (!l) return;
    const now = `${l.mine}>${l.theirs}:${l.possible}`;
    const changed = now !== this.toldLanguages;
    this.toldLanguages = now;
    this.feedCaptions();
    if (l.work) return this.interpreter.prepare(l.mine, l.theirs);
    this.interpreter.stop();
    $('lang-bar').hidden = true;
    if (changed && l.needed) this.addChat(l.possible ? `Messages are translated between ${language(l.theirs).name} and ${language(l.mine).name}.` : 'You speak different languages. To translate, one of you needs a computer with Chrome or Edge.', 'notice');
  }
  translationState(state, percent) {
    const name = language(this.languages?.theirs).name;
    $('lang-bar').hidden = !['tap', 'loading'].includes(state);
    $('lang-go').hidden = state !== 'tap';
    $('lang-text').textContent = state === 'tap' ? `They speak ${name}` : `Getting ${name} ready${percent ? `, ${percent}%` : ''}`;
    if (state === 'impossible') {
      this.translates = false;
      this.send({ type: 'able', translate: false });
      this.addChat(`This browser cannot translate ${name}. Microsoft Edge knows more languages.`, 'notice');
    }
    if (state === 'ready') {
      this.addChat(`Translating between ${name} and ${language(this.languages.mine).name}. It can make mistakes.`, 'notice');
      for (const id of [...this.words.keys()].slice(-60)) this.interpret(id); // what was said before it was ready
      this.onInterpreter?.((text) => this.interpreter.translate(text, false));
    }
  }
  async interpret(id) {
    const w = this.words.get(id);
    if (!w || w.done || !this.interpreter.ready) return;
    w.done = true;
    try { this.send({ type: 'translation', id, text: await this.interpreter.translate(w.text, w.mine) }); } catch (err) { console.warn('[translate]', err); }
  }
  // The translation takes the place of the message, with the original small below.
  showTranslation(id, text) {
    const w = this.words.get(id);
    if (!w) return;
    w.done = true;
    w.translated = text;
    w.node.textContent = text;
    const small = document.createElement('small');
    small.translate = false;
    small.dir = 'auto';
    small.textContent = w.text;
    w.node.after(small);
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    if (this.peekId === id) $('chat-peek').textContent = text;
    const line = $('cap-them');
    if (line.messageId === id && this.captions?.on) this.captionLine(line, text, 7000);
  }

  // ---------------- live captions ----------------
  // Called on every state update from the server.
  setCaptions(c) {
    this.captions = c;
    const on = c?.on && c.possible;
    // Nobody in this call can write captions? Then say nothing about them.
    $('btn-cc').hidden = !c?.possible && !this.captionsFailed;
    $('more').hidden = $('btn-cc').hidden && $('btn-block').hidden;
    this.explainCaptions();
    $('btn-cc').textContent = on ? 'Turn captions off' : 'Turn captions on';
    if (on !== this.toldCaptions && c?.possible) {
      if (on) this.addChat('Live captions are on. What you both say appears as text. You can turn them off in the menu at the top.', 'notice');
      else if (this.toldCaptions) this.addChat('Live captions are off.', 'notice');
      this.toldCaptions = on;
    }
    if (!on) for (const id of ['cap-me', 'cap-them']) $(id).hidden = true;
    this.feedCaptions();
  }
  // One line in the menu that answers "why do I see no words?"
  explainCaptions() {
    const l = this.languages;
    const on = this.captions?.on && this.captions.possible && l;
    $('cc-state').hidden = !on;
    if (on) $('cc-state').textContent = !this.tracks.mic && !this.remoteMic ? 'No captions yet: both microphones are off.' : `Captions expect ${language(l.mine).name} from you and ${language(l.theirs).name} from them.`;
  }
  feedCaptions() {
    this.explainCaptions();
    if (!this.running || !this.captions?.write) return this.captioner.stopAll();
    this.captioner.update({ me: this.tracks.mic, them: this.remoteMic ? this.remoteVoice : null }, { me: language(this.languages?.mine).speech, them: language(this.languages?.theirs).speech });
  }
  showCaption({ id, mine, text, final }) {
    if (!this.captions?.on) return;
    const line = $(mine ? 'cap-me' : 'cap-them');
    line.querySelector('b').textContent = mine ? t('You') : $('remote-label').textContent;
    line.messageId = id;
    this.captionLine(line, text, final ? 5000 : 9000);
    if (final) this.addChat(text, mine ? 'mine' : 'theirs', { id, spoken: true });
  }
  captionLine(line, text, ms) {
    line.querySelector('span').textContent = text.length > 160 ? `… ${text.slice(-160).replace(/^\S*\s/, '')}` : text;
    line.hidden = false;
    clearTimeout(line.timer);
    line.timer = setTimeout(() => (line.hidden = true), ms);
  }

  showRemote({ mic = false, cam = false, screen = false }) {
    this.remoteMic = mic;
    this.feedCaptions();
    $('remote-cam').hidden = !cam;
    $('tile-screen').hidden = !screen;
    if (!screen && $('tile-screen').classList.contains('max')) this.maximize(null);
    setIcon($('remote-mic'), mic ? 'mic' : 'mic-off');
    $('remote-mic').setAttribute('aria-label', mic ? 'Their microphone is on' : 'Their microphone is off');
    this.layout();
  }

  // Works out the size of every picture. Cameras may lose a little at the edges
  // to fill the space, but never enough to cut a face. A shared screen is always
  // shown whole, because its edges matter.
  layout() {
    const stage = $('stage');
    const W = stage.clientWidth, H = stage.clientHeight, gap = 10;
    if (W < 40 || H < 40) return;
    const ratio = (id) => { const v = $(id); return !v.hidden && v.videoWidth ? v.videoWidth / v.videoHeight : 4 / 3; };
    const people = [['tile-remote', ratio('remote-cam')]];
    if (!$('tile-self').hidden) people.push(['tile-self', ratio('local-cam')]);

    const box = (x, y, w, h, r, slack) => {
      const shape = Math.min(r * slack, Math.max(r / slack, w / h));
      const bw = Math.min(w, h * shape), bh = bw / shape;
      return { x: x + (w - bw) / 2, y: y + (h - bh) / 2, w: bw, h: bh };
    };
    const place = (id, b) => Object.assign($(id).style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });
    const split = (x, y, w, h, sideways) => {
      const n = people.length;
      const cw = sideways ? (w - gap * (n - 1)) / n : w, ch = sideways ? h : (h - gap * (n - 1)) / n;
      return people.map(([id, r], i) => [id, box(x + (sideways ? i * (cw + gap) : 0), y + (sideways ? 0 : i * (ch + gap)), cw, ch, r, 1.5)]);
    };

    if (!$('tile-screen').hidden) {
      const v = $('remote-screen');
      const r = v.videoWidth ? v.videoWidth / v.videoHeight : 16 / 9;
      const wide = W > H * 1.2;
      const strip = wide ? Math.min(230, W * 0.25) : Math.min(150, H * 0.3);
      place('tile-screen', wide ? box(0, 0, W - strip - gap, H, r, 1) : box(0, 0, W, H - strip - gap, r, 1));
      const tall = Math.min(H, people.length * strip * 0.8);
      const spots = wide ? split(W - strip, (H - tall) / 2, strip, tall, false) : split(0, H - strip, W, strip, true);
      spots.forEach((s) => place(...s));
    } else {
      // Two people: side by side or stacked, whichever gives bigger pictures.
      const area = (list) => list.reduce((sum, [, b]) => sum + b.w * b.h, 0);
      const [a, b] = [split(0, 0, W, H, true), split(0, 0, W, H, false)];
      (area(a) >= area(b) ? a : b).forEach((s) => place(...s));
    }
  }

  status(text) { this.statusText = text; this.showStatus(); }
  showStatus() {
    const text = this.peerOnline === false ? 'Reconnecting' : this.statusText || '';
    $('call-status').textContent = text;
    $('call-status').dataset.ok = text === 'Connected';
  }
  clock() {
    if (!this.running) return;
    const s = this.connectedAt ? Math.floor((Date.now() - this.connectedAt) / 1000) : null;
    $('call-time').textContent = s === null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // ---------------- chat ----------------
  openChat(open) {
    this.chatOpen = open;
    $('call').classList.toggle('chat-open', open);
    $('btn-chat').setAttribute('aria-expanded', open);
    if (open) {
      this.unread = 0;
      $('chat-peek').hidden = true;
      $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    }
    $('unread').hidden = !this.unread;
  }
  showHistory(items) {
    $('chat-log').replaceChildren();
    this.lastFrom = null;
    this.words.clear();
    for (const m of items) {
      this.addChat(m.text, m.mine ? 'mine' : 'theirs', m);
      if (m.translation) this.showTranslation(m.id, m.translation);
    }
    this.unread = 0;
    $('unread').hidden = $('chat-peek').hidden = true;
  }
  // Everything said and written so far, in my language where it was translated.
  transcript() {
    return [...this.words.values()].map((w) => ({ who: w.mine ? 'Agent' : 'Customer', text: w.translated || w.text }));
  }
  addChat(text, who, { id = null, at = Date.now(), name = null, spoken = false } = {}) {
    const p = document.createElement('p');
    const author = `${who}${name || ''}${spoken ? ':spoken' : ''}`;
    p.className = `${who}${spoken ? ' spoken' : ''}${author === this.lastFrom ? ' same' : ''}`;
    const words = document.createElement('span');
    words.translate = who === 'notice'; // what people write is not ours to change
    words.dir = 'auto'; // Arabic and Hebrew run the other way
    p.append(words);
    words.textContent = text; // textContent, never innerHTML: chat can't inject code
    if (who !== 'notice') {
      $('chat-empty').hidden = true;
      const when = document.createElement('time');
      when.textContent = (spoken ? 'Said ' : '') + new Date(at).toLocaleTimeString(currentLanguage(), { hour: 'numeric', minute: '2-digit' });
      p.append(when);
    }
    if (name && author !== this.lastFrom) {
      const by = document.createElement('b');
      by.textContent = name;
      p.prepend(by);
    }
    this.lastFrom = author;
    if (id) {
      this.words.set(id, { text, mine: who === 'mine', node: words, done: false });
      this.interpret(id);
    }
    $('chat-log').append(p);
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    if (!this.chatOpen && who !== 'mine' && !spoken) {
      if (who === 'theirs') $('unread').textContent = ++this.unread;
      $('unread').hidden = !this.unread;
      $('chat-peek').translate = who === 'notice';
      $('chat-peek').textContent = text;
      this.peekId = id;
      $('chat-peek').hidden = false;
      clearTimeout(this.peekTimer);
      this.peekTimer = setTimeout(() => ($('chat-peek').hidden = true), 6000);
    }
  }
}

export const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="/icons.svg#${name}"></use></svg>`;
const setIcon = (parent, name) => parent.querySelector('use').setAttribute('href', `/icons.svg#${name}`);
export const initials = (name) => name.split(/\s+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).map((w) => w[0]).filter((c, i, all) => i === 0 || i === all.length - 1).join('').toUpperCase();

const control = (id, ic, label) => `<button type="button" class="ctl" id="${id}"><i>${icon(ic)}</i><span>${label}</span></button>`;

const maxButton = `<button type="button" class="max-btn" aria-label="Full screen">${icon('full')}</button>`;

// The call screen, used by both sides.
const VIEW = `
  <div class="call-main">
    <div class="call-top">
      <div><strong id="brand" translate="no"></strong><span id="call-status" role="status"></span></div>
      <details id="more" hidden><summary aria-label="More">⋮</summary><div><p id="cc-state" hidden></p><button type="button" id="btn-cc"></button><button type="button" id="btn-block" hidden>Block this person</button></div></details>
      <span id="call-time"></span>
    </div>
    <p id="sharing" hidden><span id="sharing-text"></span><button type="button" id="stop-sharing">Stop sharing</button></p>
    <div id="esc-bar" hidden><span id="esc-text" role="status"></span><button type="button" id="esc-more">Details</button><button type="button" id="esc-go">Hand over</button></div>
    <div id="line-bar" hidden><span id="line-text" role="status"></span><button type="button" id="line-hold">Hold for me</button></div>
    <div id="lang-bar" hidden><span id="lang-text" role="status"></span><button type="button" id="lang-go">Translate</button></div>
    <div id="stage">
      <div class="tile" id="tile-screen" hidden>
        <div class="pan"><video id="remote-screen" autoplay playsinline muted></video></div>${maxButton}
      </div>
      <div class="tile" id="tile-remote">
        <div id="avatar" aria-hidden="true"></div>
        <div class="pan"><video id="remote-cam" autoplay playsinline muted hidden></video></div>${maxButton}
        <div class="who"><span id="remote-mic" role="img">${icon('mic-off')}</span><span id="remote-label"></span></div>
      </div>
      <div class="tile" id="tile-self" hidden>
        <div class="pan"><video id="local-cam" autoplay playsinline muted></video></div>${maxButton}
        <div class="who">You</div>
      </div>
    </div>
    <audio id="remote-audio" autoplay></audio>
    <audio id="remote-sound" autoplay></audio>
    <div class="float">
      <div id="captions" translate="no"><p id="cap-them" hidden><b></b><span></span></p><p id="cap-me" hidden><b></b><span></span></p></div>
      <button type="button" id="btn-unmute" hidden>${icon('sound')} Tap to hear them</button>
      <p id="chat-peek" hidden></p>
      <p id="mic-hint">Your microphone is off. Tap Unmute to talk.</p>
    </div>
    <div class="dock">
      ${control('btn-mic', 'mic-off', 'Unmute')}
      ${control('btn-cam', 'cam-off', 'Start video')}
      ${control('btn-screen', 'screen', 'Share')}
      <button type="button" class="ctl" id="btn-chat"><i>${icon('chat')}<b id="unread" hidden></b></i><span>Chat</span></button>
      <button type="button" class="ctl" id="btn-escalate" hidden><i>${icon('escalate')}</i><span>Escalate</span></button>
      ${control('btn-end', 'end', 'End')}
    </div>
  </div>
  <aside class="panel" aria-label="Chat">
    <div class="panel-top"><h2>Chat</h2><select data-language class="lang" aria-label="Language"></select><button type="button" id="chat-close" aria-label="Close chat">${icon('close')}</button></div>
    <div id="panel-extra"></div>
    <div id="chat-scroll">
      <p id="chat-empty"></p>
      <div id="chat-log" aria-live="polite"></div>
    </div>
    <form id="chat-form">
      <input id="chat-input" maxlength="1000" autocomplete="off" enterkeyhint="send" aria-label="Message" placeholder="Write a message">
      <button aria-label="Send message">${icon('send')}</button>
    </form>
  </aside>`;

// One WebSocket that signs in, reconnects by itself, and stops when told to.
// Our server always answers in JSON. Anything else is an error page from the
// company that carries the public link, which means that link is no longer alive.
export async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch {
    throw new Error(`This address no longer reaches liveConnect (${res.status}). It was probably restarted with a new address. Scan the newest code.`);
  }
}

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
    // After a phone wakes up, its old connection may be dead without knowing it.
    refresh: () => {
      if (stopped) return;
      ws.onclose = ws.onmessage = null;
      ws.close();
      dropped = true;
      open();
    },
    send: (msg) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); },
    close: () => { stopped = true; ws.close(); },
  };
}
