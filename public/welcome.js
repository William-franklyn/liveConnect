// welcome.js : someone opened their one-time link to choose a password.
import { ready } from '/i18n.js';
import { readJson } from '/call.js';

const $ = (id) => document.getElementById(id);
// The key stands after the #, a part browsers never send to a server by themselves.
const key = new URLSearchParams(location.hash.slice(1)).get('door');
history.replaceState(null, '', location.pathname);
async function ask(body) {
  const res = await fetch('/api/door', { method: 'POST', body: JSON.stringify({ key, ...body }) });
  const answer = await readJson(res);
  if (!res.ok) throw new Error(answer.error);
  return answer;
}
const say = (err) => ($('text').textContent = err instanceof TypeError ? 'Could not reach the server.' : err.message);

$('form').onsubmit = async (e) => {
  e.preventDefault();
  if ($('password').value !== $('again').value) return ($('text').textContent = 'The two passwords are not the same.');
  try {
    await ask({ password: $('password').value });
    location.replace('/admin');
  } catch (err) { say(err); }
};
await ready;
try {
  const { name, email } = await ask({});
  $('title').textContent = `Welcome, ${name}`;
  $('text').textContent = `You sign in with ${email}. Choose your password.`;
  $('email').value = email; // lets a password manager save the two together
  $('form').hidden = false;
  $('password').focus();
} catch (err) {
  say(err);
  $('home').hidden = false;
}
