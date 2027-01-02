// notify.js
// Reaches people who do not use liveConnect, where they already are: by email
// and in Slack. Both are optional. The passwords live in a private .env file.

import nodemailer from 'nodemailer';
import { COMPLETE, wordsFor } from './words.js';

export function createNotifier(env = process.env) {
  const mail = env.EMAIL_USER && env.EMAIL_PASSWORD ? nodemailer.createTransport({
    host: env.EMAIL_HOST || 'smtp.gmail.com', port: Number(env.EMAIL_PORT || 465), secure: Number(env.EMAIL_PORT || 465) === 465,
    auth: { user: env.EMAIL_USER, pass: env.EMAIL_PASSWORD }, connectionTimeout: 10_000, socketTimeout: 15_000,
  }) : null;
  const slack = /^https:\/\/hooks\.slack\.com\//.test(env.SLACK_WEBHOOK_URL || '') ? env.SLACK_WEBHOOK_URL : null;

  return {
    hasEmail: !!mail,
    hasSlack: !!slack,
    async email(to, invite) {
      await mail.sendMail({ from: { name: invite.brand, address: env.EMAIL_USER }, to, subject: wordsFor(invite.language)(`Can you help right now? ${invite.category}`), text: emailText(invite) });
    },
    // To a customer who asked for it. Never anything else.
    async later(to, message) {
      const { subject, text } = laterText(message);
      await mail.sendMail({ from: { name: message.brand, address: env.EMAIL_USER }, to, subject, text });
    },
    // To staff: an invitation, a new password, or a test.
    async account(to, { brand, language, subject, lines }) {
      const t = wordsFor(language);
      await mail.sendMail({ from: { name: brand, address: env.EMAIL_USER }, to, subject: t(subject), text: lines.map((l) => (l.startsWith('http') ? l : t(l))).join('\n') });
    },
    async slack(invite) {
      const res = await fetch(slack, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(slackMessage(invite)), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Slack answered ${res.status}`);
    },
  };
}

// The customer's name is left out on purpose: email and Slack keep copies.
// What the colleague wrote (the note) stays exactly as they wrote it.
export function emailText({ from, category, note, link, minutes, language }) {
  const t = wordsFor(language);
  return [
    t(`${from} is with a customer and needs someone who can help.`), '',
    t(`Topic: ${category}`), `${t('Note:')} ${note}`, '',
    `${t('Join here:')} ${link}`, '',
    t(`The first person to join gets it. The link works for ${minutes} minutes and only once. You do not need an account.`),
  ].join('\n');
}

// kind: 'booked' (a call was planned), 'news' (what staff wrote), 'call' (ready now)
export function laterText({ kind, brand, from, note, link, at, zone, language }) {
  const code = COMPLETE.includes(language) ? language : String(language).split('-')[0];
  const t = wordsFor(code);
  const when = at && new Intl.DateTimeFormat(code, { timeZone: zone, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(at);
  const [subject, ...lines] = {
    booked: [`Your call with ${brand}`, t(`Your call is planned for ${when}.`), '', t('Open this link at that time. You do not need an app:'), link],
    news: ['News about your request', note, '', t('Did it work? Tell us here, or talk to us again:'), link],
    call: [`${from} is ready for your call`, note, '', t('Open this link to start. You do not need an app:'), link],
  }[kind];
  return { subject: t(subject), text: [...lines, '', from === brand ? brand : `${from}, ${brand}`].join('\n') };
}

export function slackMessage({ from, category, note, link, minutes, language }) {
  const t = wordsFor(language);
  // These three characters could otherwise turn into Slack links or @mentions.
  const safe = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return {
    text: safe(t(`${from} needs help with a customer: ${category}`)),
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*${safe(t(`${from} needs someone who can help a customer`))}*\n${safe(t(category))}\n>${safe(note).replace(/\n/g, '\n>')}` } },
      { type: 'actions', elements: [{ type: 'button', style: 'primary', text: { type: 'plain_text', text: t('Join the call') }, url: link }] },
      { type: 'context', elements: [{ type: 'mrkdwn', text: t(`First to join gets it. Works for ${minutes} minutes.`) }] },
    ],
  };
}
