// i18n.js : shows the whole app in another language, and changes it live.
//
// The pages are written in English. This file watches the page, looks up every
// text in the phrase book of the chosen language and swaps it before it is
// drawn. A text that is not in the book simply stays English. Whatever people
// write themselves is marked translate="no" and is never touched here.

import '/phrase.js';
import { COMPLETE, fillLanguages, guessLanguage, language } from '/languages.js';

const BOOKS = { ...Object.fromEntries(COMPLETE.filter((c) => c !== 'en').map((c) => [c, c])), 'zh-Hant': 'zh' };
const ATTRIBUTES = ['placeholder', 'aria-label', 'title', 'alt'];
const isStaff = !['/help'].includes(location.pathname);
const KEY = isStaff ? 'staff-language' : 'language';

let find = (text) => text;
// The company's language, chosen by the person who set the company up. The server
// writes it into every page. Everyone starts in it and can switch for themselves.
const { company, guests } = document.documentElement.dataset;
const first = !company || (!isStaff && guests === 'auto') ? guessLanguage(company) : company;
let current = language(localStorage.getItem(KEY) || first).code;
const english = new WeakMap(); // node -> { source, shown }

export const currentLanguage = () => current;
export const t = (text) => find(text); // for the few texts that are not on the page

function swap(holder, slot, read, write) {
  let memory = english.get(holder);
  if (!memory) english.set(holder, (memory = {}));
  const now = read();
  if (memory[slot]?.shown !== now) memory[slot] = { source: now }; // the code wrote something new
  const shown = find(memory[slot].source);
  memory[slot].shown = shown;
  if (shown !== now) write(shown);
}
const skip = (el) => !el || el.closest('[translate="no"], script, style');
function text(node) {
  if (node.data.trim() && !skip(node.parentElement)) swap(node, 'text', () => node.data, (v) => (node.data = v));
}
function attributes(el) {
  if (skip(el)) return;
  for (const a of ATTRIBUTES) if (el.hasAttribute(a)) swap(el, a, () => el.getAttribute(a), (v) => el.setAttribute(a, v));
}
function sweep(root) {
  if (root.nodeType === Node.TEXT_NODE) return text(root);
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = root; n; n = walker.nextNode()) n.nodeType === Node.TEXT_NODE ? text(n) : attributes(n);
}

async function apply(code) {
  let book = {};
  if (BOOKS[code]) {
    try { book = await (await fetch(`/words/${BOOKS[code]}.json`)).json(); } catch { console.warn('No phrase book for', code); }
  }
  if (code !== current) return; // changed again meanwhile
  find = makePhrases(book);
  document.documentElement.lang = BOOKS[code] ? code : 'en';
  sweep(document.documentElement);
  for (const s of document.querySelectorAll('select[data-language]')) s.value = code;
  // Phone alerts arrive while the app is closed, so leave the book where they can find it.
  if (isStaff) self.caches?.open('words').then((c) => c.put('/words', new Response(JSON.stringify(book)))).catch(() => {});
}

// "keep" is false while someone is setting up the company: then it is not a personal choice.
export function setLanguage(code, keep = true) {
  current = language(code).code;
  if (keep) localStorage.setItem(KEY, current);
  else localStorage.removeItem(KEY);
  dispatchEvent(new CustomEvent('language', { detail: current }));
  return apply(current);
}

// Every <select data-language> on the page becomes a language button.
export function mountPickers(root = document) {
  for (const s of root.querySelectorAll('select[data-language]')) {
    s.translate = false;
    fillLanguages(s, current);
    s.onchange = () => setLanguage(s.value);
  }
}

new MutationObserver((changes) => {
  for (const c of changes) {
    if (c.type === 'characterData') text(c.target);
    else if (c.type === 'attributes') attributes(c.target);
    else for (const n of c.addedNodes) sweep(n);
  }
}).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
mountPickers();
export const ready = apply(current);
