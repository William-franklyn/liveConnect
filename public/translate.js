// translate.js : translates inside the browser. Free and private: the words never
// leave this computer. The browser downloads a language pack the first time.
//
// Like captions, one computer in the call does the work for both people.

export const canTranslate = () => 'Translator' in self;

export class Interpreter {
  // onState(state, percent): 'tap' | 'loading' | 'ready' | 'impossible'
  constructor(onState) {
    this.onState = onState;
    this.pair = null;
  }

  // mine and theirs are language codes. Safe to call again with the same pair.
  async prepare(mine, theirs, { tapped = false } = {}) {
    const pair = `${mine}>${theirs}`;
    if (this.pair === pair && !tapped) return;
    if (this.pair !== pair) this.stop();
    this.pair = pair;
    const still = () => this.pair === pair;
    const ways = [{ sourceLanguage: theirs, targetLanguage: mine }, { sourceLanguage: mine, targetLanguage: theirs }];
    try {
      if (!tapped) {
        const known = await Promise.all(ways.map((w) => Translator.availability(w)));
        if (!still()) return;
        if (known.includes('unavailable')) return this.onState('impossible');
        // Browsers only start a download right after a tap.
        if (known.some((k) => k !== 'available')) return this.onState('tap');
      }
      this.onState('loading', 0);
      const make = (way) => Translator.create({ ...way, monitor: (m) => m.addEventListener('downloadprogress', (e) => still() && this.onState('loading', Math.round(e.loaded * 100))) });
      // Both are asked for in the same tap. If the browser counts that tap only
      // once, the second one is tried again when the first has finished.
      const [first, second] = ways.map((w) => make(w));
      second.catch(() => {});
      this.toMe = await first;
      this.toThem = await second.catch(() => make(ways[1]));
      if (!still()) return;
      this.ready = true;
      this.onState('ready');
    } catch (err) {
      if (!still()) return;
      console.warn('[translate]', err);
      this.onState(err.name === 'NotAllowedError' ? 'tap' : 'impossible');
    }
  }
  translate(text, mine) {
    return (mine ? this.toThem : this.toMe).translate(text);
  }
  stop() {
    this.toMe?.destroy?.();
    this.toThem?.destroy?.();
    this.pair = this.toMe = this.toThem = null;
    this.ready = false;
  }
}
