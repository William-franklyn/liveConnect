// notify.js
// Reaches people who do not use liveConnect, where they already are: by email
// and in Slack. Both are optional. The passwords live in a private .env file.

import nodemailer from 'nodemailer';
import { wordsFor } from './words.js';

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
