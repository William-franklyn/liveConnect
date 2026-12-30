// tailscale.js
// The better online mode: a free public address that never changes, so staff
// phones stay connected and nobody waits for a new link at every start. It
// needs the Tailscale program, signed in, on this laptop.

import { spawn, execFile } from 'node:child_process';

const PLACES = ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

// The program to run, or null when it is missing or not signed in.
export async function findTailscale(run = (file) => new Promise((ok, no) => execFile(file, ['status', '--json'], { timeout: 8000, maxBuffer: 1e7 }, (err, out) => (out ? ok(out) : no(err))))) {
  for (const file of PLACES) {
    try {
      if (JSON.parse(await run(file)).BackendState === 'Running') return file;
      console.log('  Tailscale is installed but not signed in. Open it and sign in to get an address that never changes.');
      return null;
    } catch {} // not in this place
  }
  return null;
}

// Runs until we stop it. onUrl gets the address, onApprove the page where the
// owner has to allow public links once.
export function startFunnel(file, port, { onUrl, onApprove, onExit }) {
  const child = spawn(file, ['funnel', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  let found = false, asked = false;
  const read = (chunk) => {
    if (found) return;
    text += chunk;
    const allow = text.match(/https:\/\/login\.tailscale\.com\/\S+(?=\s)/);
    if (allow && !asked) { asked = true; onApprove(allow[0]); }
    const url = text.match(/https:\/\/[\w.-]+\.ts\.net/);
    if (url) { found = true; onUrl(url[0]); }
  };
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  child.on('error', (err) => onExit(err.message, found));
  child.on('exit', () => onExit(text.trim().split('\n').at(-1) || 'it stopped', found));
  return child;
}
