// languages.js : the languages people can choose. "speech" is what the caption
// tool wants to hear, "code" is what the translator wants.
export const LANGUAGES = [
  ['en', 'en-US', 'English'], ['id', 'id-ID', 'Bahasa Indonesia'], ['zh', 'zh-CN', '中文 (简体)'], ['zh-Hant', 'zh-TW', '中文 (繁體)'],
  ['ja', 'ja-JP', '日本語'], ['ko', 'ko-KR', '한국어'], ['ru', 'ru-RU', 'Русский'], ['uk', 'uk-UA', 'Українська'],
  ['fr', 'fr-FR', 'Français'], ['de', 'de-DE', 'Deutsch'], ['es', 'es-ES', 'Español'], ['pt', 'pt-BR', 'Português'],
  ['it', 'it-IT', 'Italiano'], ['nl', 'nl-NL', 'Nederlands'], ['pl', 'pl-PL', 'Polski'], ['tr', 'tr-TR', 'Türkçe'],
  ['ar', 'ar-SA', 'العربية'], ['he', 'he-IL', 'עברית'], ['hi', 'hi-IN', 'हिन्दी'], ['th', 'th-TH', 'ไทย'],
  ['vi', 'vi-VN', 'Tiếng Việt'], ['sw', 'sw-TZ', 'Kiswahili'],
].map(([code, speech, name]) => ({ code, speech, name }));

// The languages the whole app exists in: English, and each file in public/words.
export const COMPLETE = ['en', 'tr', 'es', 'ru', 'id', 'fr', 'de', 'zh', 'sw'];

export const language = (code) => LANGUAGES.find((l) => l.code === code) || LANGUAGES[0];

// Guess from the phone or browser settings. People can always change it.
export function guessLanguage(otherwise = 'en') {
  for (const wanted of navigator.languages || [navigator.language]) {
    if (/^zh-(TW|HK|MO|Hant)/i.test(wanted)) return 'zh-Hant';
    const found = LANGUAGES.find((l) => l.code === wanted.split('-')[0]);
    if (found) return found.code;
  }
  return otherwise;
}

export function fillLanguages(select, chosen, list = LANGUAGES) {
  select.replaceChildren(...list.map((l) => Object.assign(document.createElement('option'), { value: l.code, textContent: l.name })));
  select.value = language(chosen).code;
}
