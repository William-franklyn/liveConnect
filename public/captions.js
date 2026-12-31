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
  // onText({ who: 'me' | 'them', text, final }), onFail() when the service gives up
  constructor({ onText, onFail }) {
    this.onText = onText;
    this.onFail = onFail;
    this.voices = {};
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
    delete this.voices[who];
    voice?.recognition.abort();
  }
  stopAll() {
    this.stop('me');
    this.stop('them');
  }

  listen(who, track, language) {
    const recognition = new Speech();
    const voice = (this.voices[who] = { track, language, recognition, failures: 0 });
    const mine = () => this.voices[who] === voice; // false once it was replaced
    let sent = 0;
    Object.assign(recognition, { lang: language, continuous: true, interimResults: true });
    recognition.onresult = (e) => {
      if (!mine()) return;
      voice.failures = 0;
      let unfinished = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const text = e.results[i][0].transcript.trim();
        if (e.results[i].isFinal) { if (text) this.onText({ who, text, final: true }); } else unfinished += `${text} `;
      }
      if (unfinished.trim() && Date.now() - sent > 300) { sent = Date.now(); this.onText({ who, text: unfinished.trim(), final: false }); }
    };
    recognition.onerror = (e) => { voice.error = e.error; if (!['no-speech', 'aborted'].includes(e.error)) voice.failures++; };
    // The service stops by itself after a silence, so start it again.
    recognition.onend = () => {
      if (!mine()) return;
      if (voice.failures >= 5 || ['not-allowed', 'service-not-allowed', 'language-not-supported'].includes(voice.error)) {
        this.stopAll();
        return this.onFail();
      }
      setTimeout(() => { if (mine()) this.begin(voice, who); }, 250 + voice.failures * 1000);
    };
    this.begin(voice, who);
  }
  begin(voice, who) {
    if (voice.track.readyState !== 'live') return this.stop(who);
    voice.error = null;
    try { voice.recognition.start(voice.track); } catch (err) { console.warn('[captions]', err); }
  }
}
