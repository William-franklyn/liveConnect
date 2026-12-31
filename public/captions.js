// captions.js : turns speech into text with the browser's own speech tool. Free.
//
// Only Chrome and Edge on a computer can listen to a track we choose, so one
// such computer writes down BOTH voices, each separately, and that is how we
// know who said what. Phones cannot do it: the speech tool and the call fight
// over the microphone. A person on a phone still sees the captions, as long as
// the other side is on a computer.

const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;

export function canCaption() {
  if (!Speech || !navigator.userAgentData || navigator.userAgentData.mobile) return false;
  // Older versions ignore the track and would listen to the wrong microphone.
  // A version that understands tracks refuses this empty object at once.
  const test = new Speech();
  try { test.start({}); test.abort(); return false; } catch (err) { return err instanceof TypeError; }
}

export class Captioner {
  // onText({ who: 'me' | 'them', text, final }), onFail(why) when the service gives up
  constructor({ onText, onFail, onQuiet }) {
    this.onText = onText;
    this.onFail = onFail;
    this.onQuiet = onQuiet; // hears a voice, gets no words
    this.voices = {};
    this.watch = setInterval(() => this.check(), 500);
  }

  // The speech service sometimes goes quiet without an error. So we also measure
  // the sound: if someone clearly talks for a while and no word comes back, the
  // listening is started again, and after three times we say so.
  check() {
    for (const [who, v] of Object.entries(this.voices)) {
      if (!v.meter) continue;
      v.meter.getFloatTimeDomainData(v.samples);
      const loud = Math.sqrt(v.samples.reduce((sum, x) => sum + x * x, 0) / v.samples.length) > 0.015;
      if (loud) v.unheard += 500;
      if (v.unheard < 6000) continue;
      v.unheard = 0;
      if (++v.deaf === 3) this.onQuiet(); // told once, but it keeps trying
      const { track, language, deaf } = v;
      this.stop(who);
      this.listen(who, track, language, deaf);
    }
  }
  // Call this whenever something changes. A null track means that voice is off.
  update(tracks, languages) {
    for (const who of ['me', 'them']) {
      const track = tracks[who]?.readyState === 'live' ? tracks[who] : null;
      if (this.voices[who]?.track === (track ?? undefined) && (!track || this.voices[who].language === languages[who])) continue;
      this.stop(who);
      if (track) this.listen(who, track, languages[who]);
    }
  }
  stop(who) {
    const voice = this.voices[who];
    if (voice) this.keep(who, voice);
    delete this.voices[who];
    voice?.source?.disconnect();
    voice?.recognition.abort();
  }
  // Words that were shown but not finished when the listening ended still belong
  // in the chat, so nothing that was said gets lost.
  keep(who, voice) {
    const text = voice.pending;
    voice.pending = '';
    if (text) this.onText({ who, text, final: true });
  }
  stopAll() {
    this.stop('me');
    this.stop('them');
  }

  listen(who, track, language, deaf = 0) {
    const recognition = new Speech();
    const voice = (this.voices[who] = { track, language, recognition, failures: 0, unheard: 0, deaf });
    this.measure(voice);
    const mine = () => this.voices[who] === voice; // false once it was replaced
    let sent = 0;
    Object.assign(recognition, { lang: language, continuous: true, interimResults: true });
    recognition.onresult = (e) => {
      if (!mine()) return;
      voice.failures = voice.unheard = voice.deaf = 0;
      let unfinished = '';
      voice.pending = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript.trim();
        if (e.results[i].isFinal) { if (text) this.onText({ who, text, final: true }); } else unfinished += `${text} `;
      }
      voice.pending = unfinished.trim();
      if (unfinished.trim() && Date.now() - sent > 300) { sent = Date.now(); this.onText({ who, text: unfinished.trim(), final: false }); }
    };
    recognition.onerror = (e) => { voice.error = e.error; if (e.error !== 'no-speech') voice.failures++; };
    // The service stops by itself after a silence, so start it again.
    recognition.onend = () => {
      if (!mine()) return;
      this.keep(who, voice);
      if (voice.failures >= 5 || ['not-allowed', 'service-not-allowed', 'language-not-supported'].includes(voice.error)) {
        this.stopAll();
        return this.onFail(voice.error);
      }
      setTimeout(() => { if (mine()) this.begin(voice, who); }, 250 + voice.failures * 1000);
    };
    this.begin(voice, who);
  }
  measure(voice) {
    try {
      this.audio ??= new AudioContext();
      if (this.audio.state === 'suspended') this.audio.resume().catch(() => {});
      voice.source = this.audio.createMediaStreamSource(new MediaStream([voice.track]));
      voice.meter = this.audio.createAnalyser();
      voice.samples = new Float32Array(voice.meter.fftSize);
      voice.source.connect(voice.meter); // only measured, never played
    } catch (err) { console.warn('[captions] no sound meter', err); }
  }
  begin(voice, who) {
    if (voice.track.readyState !== 'live') return this.stop(who);
    voice.error = null;
    try { voice.recognition.start(voice.track); } catch (err) { console.warn('[captions]', err); }
  }
}
