import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelay } from '../server/relay.js';

const stun = { urls: ['stun:example.test'] };
const env = { CLOUDFLARE_TURN_ID: 'abc', CLOUDFLARE_TURN_TOKEN: 'secret' };

test('without settings there is no relay', async () => {
  const list = [stun];
  assert.equal(await startRelay(list, {}), 'off');
  assert.deepEqual(list, [stun]);
});

test('a relay with a fixed password is added', async () => {
  const list = [stun];
  assert.equal(await startRelay(list, { TURN_URL: 'turn:a.test, turns:b.test', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p' }), 'on');
  assert.deepEqual(list[1], { urls: ['turn:a.test', 'turns:b.test'], username: 'u', credential: 'p' });
});

test('Cloudflare makes the password, the key stays on the server', async () => {
  const list = [stun];
  let asked;
  const ask = async (url, options) => {
    asked = { url, options };
    return Response.json({ iceServers: [{ urls: ['stun:x'] }, { urls: ['turn:x:3478?transport=udp', 'turn:x:53?transport=udp', 'turns:x:443?transport=tcp'], username: 'u', credential: 'p' }] }, { status: 201 });
  };
  assert.equal(await startRelay(list, env, { ask }), 'on');
  assert.match(asked.url, /keys\/abc\/credentials\/generate-ice-servers$/);
  assert.equal(asked.options.headers.Authorization, 'Bearer secret');
  assert.deepEqual(list, [stun, { urls: ['turn:x:3478?transport=udp', 'turns:x:443?transport=tcp'], username: 'u', credential: 'p' }]);
  assert.ok(!JSON.stringify(list).includes('secret'));
});

test('when Cloudflare refuses, calls still try the direct way and the owner reads why', async () => {
  const list = [stun], said = [];
  assert.equal(await startRelay(list, env, { ask: async () => new Response('', { status: 401 }), log: (x) => said.push(x) }), 'failing');
  assert.deepEqual(list, [stun]);
  assert.match(said[0], /401/);
});
