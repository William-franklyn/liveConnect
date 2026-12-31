// words.js : the same phrase books as the pages, for what the server itself
// writes: emails, Slack messages and the button on the company's website.
import fs from 'node:fs';
import '../public/phrase.js';

const read = (file) => JSON.parse(fs.readFileSync(new URL(`../public/words/${file}`, import.meta.url), 'utf8'));
// The languages the whole app exists in. English is what the code is written in.
export const COMPLETE = ['en', ...fs.readdirSync(new URL('../public/words/', import.meta.url)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5))];

const made = new Map();
export function wordsFor(code) {
  if (!COMPLETE.includes(code) || code === 'en') return (text) => text;
  if (!made.has(code)) made.set(code, makePhrases(read(`${code}.json`)));
  return made.get(code);
}
