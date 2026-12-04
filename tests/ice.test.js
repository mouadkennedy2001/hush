import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import {
  DEFAULT_STUN_URLS,
  DEFAULT_TURN_URLS,
  buildIceServers,
  createTurnCredential
} from '../src/ice.js';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

test('default ICE config includes STUN and short-lived TURN credentials', () => {
  const servers = buildIceServers({}, NOW);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0].urls, [...DEFAULT_STUN_URLS]);

  const turn = servers[1];
  assert.deepEqual(turn.urls, [...DEFAULT_TURN_URLS]);
  const expiry = Math.floor(NOW / 1000) + 3600;
  assert.equal(turn.username, `${expiry}:hush`);
  assert.equal(
    turn.credential,
    createHmac('sha1', 'openrelayprojectsecret').update(turn.username).digest('base64')
  );
});

test('TURN_DISABLED returns STUN only', () => {
  const servers = buildIceServers({ TURN_DISABLED: '1' }, NOW);
  assert.equal(servers.length, 1);
  assert.deepEqual(servers[0].urls, [...DEFAULT_STUN_URLS]);
});

test('static TURN URL and username/credential override the default relay', () => {
  const servers = buildIceServers({
    STUN_URLS: 'stun:example.test:3478',
    TURN_URLS: 'turn:turn.example.test:3478?transport=tcp',
    TURN_USERNAME: 'alice',
    TURN_CREDENTIAL: 'secret'
  }, NOW);
  assert.deepEqual(servers[0].urls, ['stun:example.test:3478']);
  assert.deepEqual(servers[1], {
    urls: ['turn:turn.example.test:3478?transport=tcp'],
    username: 'alice',
    credential: 'secret'
  });
});

test('custom TURN secret and TTL generate coturn REST credentials', () => {
  const servers = buildIceServers({
    TURN_URLS: 'turn:coturn.example.test:3478',
    TURN_SECRET: 'my-shared-secret',
    TURN_TTL_SECONDS: '120',
    TURN_LABEL: 'room'
  }, NOW);
  const turn = servers[1];
  assert.deepEqual(turn.urls, ['turn:coturn.example.test:3478']);
  assert.equal(turn.username, `${Math.floor(NOW / 1000) + 120}:room`);
  assert.equal(
    turn.credential,
    createHmac('sha1', 'my-shared-secret').update(turn.username).digest('base64')
  );
});

test('createTurnCredential clamps the TTL and exposes the expiry', () => {
  const credential = createTurnCredential({ secret: 's', ttlSeconds: 60, now: NOW });
  assert.equal(credential.expiresAt, (Math.floor(NOW / 1000) + 60) * 1000);
  assert.match(credential.username, /^\d+:hush$/);
  assert.match(credential.credential, /^[A-Za-z0-9+/]+=*$/);
});
