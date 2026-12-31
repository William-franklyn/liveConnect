// phrase.js : finds the translation of one English text. Used by the pages and
// by sw.js for phone alerts, so it is a plain script that both can load.
//
// A phrase book is { "English": "Translation" }. A key may hold gaps, such as
// "{name} picked it up: {topic}". What fills a gap is translated too when it is
// in the book. {n} {m} {s} only match whole numbers.
globalThis.makePhrases = (book) => {
  const plain = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const withGaps = Object.keys(book).filter((k) => k.includes('{'))
    .sort((a, b) => b.replace(/\{\w+\}/g, '').length - a.replace(/\{\w+\}/g, '').length) // the most specific first
    .map((key) => {
      const gaps = [];
      const rule = key.split(/(\{\w+\})/).map((part) => {
        if (!/^\{\w+\}$/.test(part)) return plain(part);
        gaps.push(part.slice(1, -1));
        return /^\{[nms]\}$/.test(part) ? '(\\d+)' : '(.+?)';
      }).join('');
      return { rule: new RegExp(`^${rule}$`, 's'), gaps, to: book[key] };
    });
  const find = (text, depth = 0) => {
    const key = text.trim();
    if (!key) return text;
    let out = Object.hasOwn(book, key) ? book[key] : null;
    if (out === null && depth < 3) {
      for (const { rule, gaps, to } of withGaps) {
        const hit = rule.exec(key);
        if (!hit) continue;
        const filled = Object.fromEntries(gaps.map((g, i) => [g, find(hit[i + 1], depth + 1)]));
        out = to.replace(/\{(\w+)\}/g, (_, g) => filled[g] ?? '');
        break;
      }
    }
    return out === null ? text : text.replace(key, () => out); // keeps the spaces around it
  };
  return find;
};
