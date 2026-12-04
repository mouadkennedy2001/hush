import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createHushServer } from '../src/app.js';
import { io as ioClient } from 'socket.io-client';
import {
  E2EE_VERSION,
  E2EE_ALGORITHM,
  MAX_E2EE_TEXT_BYTES,
  MAX_E2EE_META_BYTES,
  cleanE2eeEnvelope,
  cleanAttachmentCrypto,
  hasE2ee
} from '../src/e2ee.js';
import {
  e2eeSupported,
  generateKeyRaw,
  keyFingerprint,
  importE2eeKey,
  encryptText,
  decryptText,
  encryptAttachmentMeta,
  decryptAttachmentMeta,
  encryptFileBytes,
  decryptFileBytes,
  bytesToBase64Url,
  base64UrlToBytes,
  formatKeyCode,
  parseKeyInput,
  withKeyFragment,
  takeKeyFromUrl,
  saveServerKey,
  loadServerKey,
  clearServerKey,
  serverKeyStorageId
} from '../public/js/e2ee.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const KID = 'abcdef0123456789';
const IV = bytesToBase64Url(new Uint8Array(12).fill(7));

const envelope = (overrides = {}) => ({
  v: E2EE_VERSION,
  alg: E2EE_ALGORITHM,
  kid: KID,
  iv: IV,
  ct: 'AAAA',
  ...overrides
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const onceConnect = (socket) => socket.connected
  ? Promise.resolve()
  : new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });

const ack = (socket, event, payload) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${event} ack timeout`)), 5000);
  socket.emit(event, payload, (result) => {
    clearTimeout(timer);
    resolve(result);
  });
});

const nextEvent = (socket, event, timeout = 5000) => new Promise((resolve, reject) => {
  const onEvent = (payload) => {
    clearTimeout(timer);
    socket.off(event, onEvent);
    resolve(payload);
  };
  const timer = setTimeout(() => {
    socket.off(event, onEvent);
    reject(new Error(`${event} event timeout`));
  }, timeout);
  socket.on(event, onEvent);
});

async function withTempServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hush-e2ee-'));
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads')
  });
  const address = await hush.start();
  const url = `http://127.0.0.1:${address.port}`;
  try {
    return await fn({ hush, url, dir });
  } finally {
    await hush.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function createServer(url, body = {}) {
  const response = await fetch(`${url}/api/servers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'E2EE',
      ownerName: 'Owner',
      ownerDeviceId: 'device-e2ee-owner',
      ...body
    })
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function joinServer(url, server, deviceId, name) {
  const response = await fetch(`${url}/api/servers/${server.id}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceId, name, inviteCode: server.inviteCode })
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function addTextChannel(url, server, token, name) {
  const response = await fetch(`${url}/api/servers/${server.id}/channels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ name, type: 'text', deviceId: 'device-e2ee-owner' })
  });
  assert.equal(response.status, 201);
  return (await response.json()).channel;
}

function uploadForm(channelId, bytes, filename, type) {
  const form = new FormData();
  form.append('channelId', channelId);
  form.append('file', new Blob([bytes], { type }), filename);
  return form;
}

test('server E2EE validators accept only well-formed opaque envelopes', () => {
  const clean = cleanE2eeEnvelope(envelope({ extra: 'must not survive' }));
  assert.deepEqual(clean, envelope());
  assert.equal('extra' in clean, false);

  assert.equal(cleanE2eeEnvelope(null), null);
  assert.equal(cleanE2eeEnvelope([]), null);
  assert.equal(cleanE2eeEnvelope('ciphertext'), null);
  assert.equal(cleanE2eeEnvelope(envelope({ v: 2 })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ alg: 'A128GCM' })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ kid: 'short' })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ kid: 'x'.repeat(65) })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ iv: 'too-short' })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ ct: '' })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ ct: 'not base64url!' })), null);
  assert.equal(cleanE2eeEnvelope(envelope({ ct: 'A'.repeat(MAX_E2EE_TEXT_BYTES + 1) })), null);

  const meta = envelope({ iv: bytesToBase64Url(new Uint8Array(12).fill(8)), ct: 'BBBB' });
  const attachment = {
    v: E2EE_VERSION,
    alg: E2EE_ALGORITHM,
    kid: KID,
    fileIv: IV,
    meta,
    extra: 'must not survive'
  };
  const cleanAttachment = cleanAttachmentCrypto(attachment);
  assert.deepEqual(cleanAttachment, {
    v: E2EE_VERSION,
    alg: E2EE_ALGORITHM,
    kid: KID,
    fileIv: IV,
    meta
  });
  assert.equal('extra' in cleanAttachment, false);
  assert.equal(cleanAttachmentCrypto({ ...attachment, fileIv: 'bad' }), null);
  assert.equal(cleanAttachmentCrypto({ ...attachment, meta: { ...meta, kid: 'deadbeefdeadbeef' } }), null);
  assert.equal(cleanAttachmentCrypto({ ...attachment, meta: null }), null);
  assert.equal(
    cleanAttachmentCrypto({ ...attachment, meta: { ...meta, ct: 'A'.repeat(MAX_E2EE_META_BYTES + 1) } }),
    null
  );

  assert.equal(hasE2ee(envelope()), true);
  assert.equal(hasE2ee({ v: E2EE_VERSION, alg: 'A128GCM' }), false);
  assert.equal(hasE2ee(null), false);
});

test('client E2EE crypto round-trips text, file metadata, and file bytes', async () => {
  assert.equal(e2eeSupported(), true);

  const rawKey = generateKeyRaw();
  assert.match(rawKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(base64UrlToBytes(rawKey).length, 32);
  assert.notEqual(generateKeyRaw(), rawKey);

  const expectedKid = createHash('sha256')
    .update(Buffer.from(rawKey, 'base64url'))
    .digest('hex')
    .slice(0, 32);
  assert.equal(await keyFingerprint(rawKey), expectedKid);

  const key = await importE2eeKey(rawKey);
  const otherKey = await importE2eeKey(generateKeyRaw());
  const serverId = 'srv_e2ee_test';
  const plaintext = 'مرحبا — top secret / 秘密';

  const textEnvelope = await encryptText(key, plaintext, { serverId, kid: expectedKid });
  assert.equal(textEnvelope.v, E2EE_VERSION);
  assert.equal(textEnvelope.alg, E2EE_ALGORITHM);
  assert.equal(textEnvelope.kid, expectedKid);
  assert.match(textEnvelope.iv, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(await decryptText(key, textEnvelope, { serverId }), plaintext);

  // AAD binds the ciphertext to the server and context: a different server,
  // a different key, or a tampered IV must all fail authentication.
  await assert.rejects(decryptText(key, textEnvelope, { serverId: 'srv_other' }));
  await assert.rejects(decryptText(otherKey, textEnvelope, { serverId }));
  await assert.rejects(decryptText(key, {
    ...textEnvelope,
    iv: `${textEnvelope.iv[0] === 'A' ? 'B' : 'A'}${textEnvelope.iv.slice(1)}`
  }, { serverId }));
  await assert.rejects(decryptText(key, { ...textEnvelope, alg: 'A128GCM' }, { serverId }));

  const meta = await encryptAttachmentMeta(key, {
    name: 'n'.repeat(200),
    mime: 'm'.repeat(200),
    size: '42'
  }, { serverId, kid: expectedKid });
  const decodedMeta = await decryptAttachmentMeta(key, meta, { serverId });
  assert.equal(decodedMeta.name, 'n'.repeat(120));
  assert.equal(decodedMeta.mime, 'm'.repeat(100));
  assert.equal(decodedMeta.size, 42);

  const fileBytes = encoder.encode('file bytes that must stay private');
  const { fileIv, ciphertext } = await encryptFileBytes(key, fileBytes, { serverId });
  assert.match(fileIv, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(ciphertext.length, fileBytes.length + 16, 'AES-GCM adds a 16-byte tag');
  assert.deepEqual(
    decoder.decode(await decryptFileBytes(key, ciphertext, { serverId, fileIv })),
    'file bytes that must stay private'
  );
  await assert.rejects(decryptFileBytes(key, ciphertext, { serverId: 'srv_other', fileIv }));
  await assert.rejects(decryptFileBytes(key, ciphertext, { serverId, fileIv: IV }));

  assert.deepEqual(bytesToBase64Url(new Uint8Array([0, 251, 255])), 'APv_');
  assert.deepEqual([...base64UrlToBytes('APv_')], [0, 251, 255]);
  assert.throws(() => base64UrlToBytes('not base64url!'));
  assert.throws(() => base64UrlToBytes(''));
  await assert.rejects(importE2eeKey(bytesToBase64Url(new Uint8Array(16))));
});

test('client E2EE key sharing formats and local storage', async () => {
  const rawKey = generateKeyRaw();
  const serverId = 'srv_share_test';

  assert.equal(formatKeyCode(serverId, rawKey), `hush-e2ee:1:${serverId}:${rawKey}`);
  assert.deepEqual(parseKeyInput(formatKeyCode(serverId, rawKey)), { serverId, key: rawKey });
  assert.deepEqual(parseKeyInput(`  ${rawKey}  `), { serverId: '', key: rawKey });
  assert.deepEqual(
    parseKeyInput(`https://hush.example/s/${serverId}?invite=ABCDEF#key=${rawKey}`),
    { serverId, key: rawKey }
  );
  assert.deepEqual(
    parseKeyInput(`https://hush.example/s/${serverId}#key=${rawKey}`),
    { serverId, key: rawKey }
  );
  assert.equal(parseKeyInput('hush-e2ee:1:srv_bad:too-short'), null);
  assert.equal(parseKeyInput('nope'), null);
  assert.equal(parseKeyInput(''), null);

  assert.equal(
    withKeyFragment(`https://hush.example/s/${serverId}?invite=ABCDEF`, rawKey),
    `https://hush.example/s/${serverId}?invite=ABCDEF#key=${rawKey}`
  );
  assert.equal(
    withKeyFragment(`https://hush.example/s/${serverId}#old`, rawKey),
    `https://hush.example/s/${serverId}#key=${rawKey}`
  );
  assert.equal(withKeyFragment('https://hush.example/s/x', 'bad'), 'https://hush.example/s/x');

  const previousStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); }
  };
  try {
    assert.equal(serverKeyStorageId(serverId), `hush:e2ee:${serverId}`);
    assert.equal(loadServerKey(serverId), '');
    assert.equal(saveServerKey(serverId, rawKey), true);
    assert.equal(loadServerKey(serverId), rawKey);
    assert.equal(saveServerKey(serverId, 'invalid'), false);
    assert.equal(loadServerKey(serverId), rawKey);
    clearServerKey(serverId);
    assert.equal(loadServerKey(serverId), '');
  } finally {
    if (previousStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousStorage;
  }

  const previousWindow = globalThis.window;
  const replaced = [];
  globalThis.window = {
    location: {
      origin: 'https://hush.example',
      hash: `#key=${rawKey}`,
      pathname: `/s/${serverId}`,
      search: '?invite=ABCDEF'
    },
    history: {
      state: { marker: 1 },
      replaceState(state, title, nextUrl) {
        replaced.push({ state, title, nextUrl });
      }
    }
  };
  try {
    assert.equal(takeKeyFromUrl(), rawKey);
    assert.deepEqual(replaced, [{
      state: { marker: 1 },
      title: '',
      nextUrl: `/s/${serverId}?invite=ABCDEF`
    }]);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('encrypted server enforces ciphertext and round-trips text, edit, reply, forward, and files', async () => {
  await withTempServer(async ({ url }) => {
    const rawKey = generateKeyRaw();
    const kid = await keyFingerprint(rawKey);
    const key = await importE2eeKey(rawKey);

    const { server, sessionToken: ownerToken } = await createServer(url, {
      e2ee: { enabled: true, kid }
    });
    assert.deepEqual(server.e2ee, { enabled: true, kid });

    const bobJoin = await joinServer(url, server, 'device-e2ee-bob', 'Bob');
    const secondChannel = await addTextChannel(url, server, ownerToken, 'random');

    const alice = ioClient(url, { transports: ['websocket'], forceNew: true });
    const bob = ioClient(url, { transports: ['websocket'], forceNew: true });
    let intruder;
    try {
      await Promise.all([onceConnect(alice), onceConnect(bob)]);
      const ja = await ack(alice, 'server:join', {
        serverId: server.id, name: 'Owner', deviceId: 'device-e2ee-owner'
      });
      const jb = await ack(bob, 'server:join', {
        serverId: server.id, name: 'Bob', deviceId: 'device-e2ee-bob', inviteCode: server.inviteCode
      });
      assert.equal(ja.ok, true);
      assert.equal(jb.ok, true);
      const textChannel = ja.server.channels.find((channel) => channel.type === 'text');

      // Plaintext is refused outright once the server is encrypted.
      const plaintextSend = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id, text: 'leaked plaintext'
      });
      assert.deepEqual(plaintextSend, { ok: false, error: 'encryption-required' });

      // A malformed envelope is treated as no envelope, so text cannot smuggle
      // plaintext through alongside it.
      const malformedSend = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id,
        text: 'smuggled plaintext',
        e2ee: { ...envelope(), iv: 'short' }
      });
      assert.deepEqual(malformedSend, { ok: false, error: 'encryption-required' });

      const firstPlain = 'top secret message';
      const firstEnvelope = await encryptText(key, firstPlain, { serverId: server.id, kid });
      const firstHeard = nextEvent(bob, 'server:chat:message');
      const firstSent = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id, text: '', e2ee: firstEnvelope
      });
      assert.equal(firstSent.ok, true);
      const first = await firstHeard;
      assert.equal(first.text, '');
      assert.deepEqual(first.e2ee, firstEnvelope);
      assert.equal(first.isOwn, false);
      assert.equal(await decryptText(key, first.e2ee, { serverId: server.id }), firstPlain);
      assert.equal(JSON.stringify(first).includes(firstPlain), false);

      const history = await fetch(
        `${url}/api/servers/${server.id}/history?channelId=${textChannel.id}`,
        { headers: { 'X-Session-Token': ownerToken } }
      ).then((response) => response.json());
      const stored = history.messages.find((message) => message.id === first.id);
      assert.equal(stored.text, '');
      assert.deepEqual(stored.e2ee, firstEnvelope);
      assert.equal(JSON.stringify(history).includes(firstPlain), false,
        'plaintext must never reach stored history or the REST response');

      // Encrypted reply quotes the source ciphertext, not a server plaintext copy.
      await sleep(750);
      const replyPlain = 'encrypted reply';
      const replyEnvelope = await encryptText(key, replyPlain, { serverId: server.id, kid });
      const replyHeard = nextEvent(bob, 'server:chat:message');
      const replySent = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id,
        text: '',
        e2ee: replyEnvelope,
        replyToId: first.id
      });
      assert.equal(replySent.ok, true);
      const reply = await replyHeard;
      assert.equal(reply.text, '');
      assert.equal(reply.replyTo.text, '');
      assert.equal(await decryptText(key, reply.replyTo.e2ee, { serverId: server.id }), firstPlain);
      assert.equal(JSON.stringify(reply).includes(firstPlain), false);

      // Edits also require ciphertext.
      const plaintextEdit = await ack(alice, 'server:chat:edit', {
        channelId: textChannel.id, messageId: first.id, text: 'plain edit'
      });
      assert.deepEqual(plaintextEdit, { ok: false, error: 'encryption-required' });

      const editedPlain = 'edited secret';
      const editedEnvelope = await encryptText(key, editedPlain, { serverId: server.id, kid });
      const editedHeard = nextEvent(bob, 'server:chat:edited');
      const edited = await ack(alice, 'server:chat:edit', {
        channelId: textChannel.id,
        messageId: first.id,
        text: '',
        e2ee: editedEnvelope
      });
      assert.equal(edited.ok, true);
      const editEvent = await editedHeard;
      assert.equal(editEvent.messageId, first.id);
      assert.equal(editEvent.text, '');
      assert.deepEqual(editEvent.e2ee, editedEnvelope);
      assert.equal(await decryptText(key, editEvent.e2ee, { serverId: server.id }), editedPlain);

      // Forwards carry the original ciphertext into the next channel.
      await sleep(750);
      const forwardedHeard = nextEvent(bob, 'server:chat:message');
      const forwarded = await ack(alice, 'server:chat:forward', {
        messageId: first.id,
        sourceChannelId: textChannel.id,
        targetChannelId: secondChannel.id
      });
      assert.equal(forwarded.ok, true);
      const wrapper = await forwardedHeard;
      assert.equal(wrapper.channelId, secondChannel.id);
      assert.equal(wrapper.text, '');
      assert.equal(wrapper.forwardedFrom.text, '');
      assert.equal(
        await decryptText(key, wrapper.forwardedFrom.e2ee, { serverId: server.id }),
        editedPlain
      );
      assert.equal(JSON.stringify(wrapper).includes(editedPlain), false);

      // Files are encrypted before upload; only opaque bytes reach the server.
      const filePlain = 'attachment secret bytes';
      const fileBytes = encoder.encode(filePlain);
      const { fileIv, ciphertext } = await encryptFileBytes(key, fileBytes, { serverId: server.id });
      const metaEnvelope = await encryptAttachmentMeta(key, {
        name: 'diary.txt', mime: 'text/plain', size: fileBytes.length
      }, { serverId: server.id, kid });
      const uploadResponse = await fetch(
        `${url}/api/servers/${server.id}/upload?channelId=${textChannel.id}&e2ee=1`,
        {
          method: 'POST',
          headers: { 'X-Session-Token': ownerToken },
          body: uploadForm(textChannel.id, ciphertext, 'diary.txt', 'text/plain')
        }
      );
      assert.equal(uploadResponse.status, 201);
      const uploaded = await uploadResponse.json();
      assert.match(uploaded.url, /\.bin$/);
      assert.equal(uploaded.name, 'Encrypted file');
      assert.equal(uploaded.mime, 'application/octet-stream');
      assert.equal(JSON.stringify(uploaded).includes('diary.txt'), false);

      const attachmentEnvelope = {
        v: E2EE_VERSION, alg: E2EE_ALGORITHM, kid, fileIv, meta: metaEnvelope
      };
      await sleep(750);
      const attachmentHeard = nextEvent(bob, 'server:chat:message');
      const attachmentSent = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id,
        text: '',
        attachment: {
          url: uploaded.url,
          name: uploaded.name,
          size: uploaded.size,
          mime: uploaded.mime,
          e2ee: attachmentEnvelope
        }
      });
      assert.equal(attachmentSent.ok, true);
      const attachmentMessage = await attachmentHeard;
      assert.deepEqual(attachmentMessage.attachment.e2ee, attachmentEnvelope);
      assert.equal(JSON.stringify(attachmentMessage).includes('diary.txt'), false);

      const download = await fetch(new URL(uploaded.url, url));
      assert.equal(download.status, 200);
      const downloadedCiphertext = new Uint8Array(await download.arrayBuffer());
      assert.equal(downloadedCiphertext.length, ciphertext.length);
      assert.deepEqual(
        decoder.decode(await decryptFileBytes(key, downloadedCiphertext, { serverId: server.id, fileIv })),
        filePlain
      );
      assert.deepEqual(
        await decryptAttachmentMeta(key, attachmentMessage.attachment.e2ee.meta, { serverId: server.id }),
        { name: 'diary.txt', mime: 'text/plain', size: fileBytes.length }
      );

      // A plaintext upload against an encrypted server is rejected before storage.
      const plaintextUpload = await fetch(
        `${url}/api/servers/${server.id}/upload?channelId=${textChannel.id}`,
        {
          method: 'POST',
          headers: { 'X-Session-Token': ownerToken },
          body: uploadForm(textChannel.id, encoder.encode('plain upload'), 'note.txt', 'text/plain')
        }
      );
      assert.equal(plaintextUpload.status, 400);
      assert.equal((await plaintextUpload.json()).error, 'encryption-required');

      // WebRTC key-exchange signalling is relayed only between members of the
      // same server; the key itself never passes through these events.
      const needHeard = nextEvent(bob, 'server:e2ee:need');
      const need = await ack(alice, 'server:e2ee:need', { kid });
      assert.equal(need.ok, true);
      const needPayload = await needHeard;
      assert.equal(needPayload.from, alice.id);
      assert.equal(needPayload.kid, kid);

      const helloHeard = nextEvent(bob, 'server:e2ee:hello');
      const hello = await ack(alice, 'server:e2ee:hello', { to: bob.id, kid });
      assert.equal(hello.ok, true);
      assert.equal((await helloHeard).from, alice.id);

      const signalHeard = nextEvent(bob, 'server:e2ee:signal');
      const signalData = { type: 'offer', sdp: 'v=0' };
      const signal = await ack(alice, 'server:e2ee:signal', {
        to: bob.id, kind: 'offer', data: signalData
      });
      assert.equal(signal.ok, true);
      const signalPayload = await signalHeard;
      assert.equal(signalPayload.from, alice.id);
      assert.equal(signalPayload.kind, 'offer');
      assert.deepEqual(signalPayload.data, signalData);

      assert.equal(
        (await ack(alice, 'server:e2ee:signal', { to: bob.id, kind: 'bogus', data: {} })).error,
        'invalid-signal'
      );
      assert.equal(
        (await ack(alice, 'server:e2ee:hello', { to: alice.id, kid })).error,
        'peer-not-found'
      );

      intruder = ioClient(url, { transports: ['websocket'], forceNew: true });
      await onceConnect(intruder);
      assert.equal(
        (await ack(intruder, 'server:e2ee:need', { kid })).error,
        'not-in-server'
      );
    } finally {
      alice.disconnect();
      bob.disconnect();
      intruder?.disconnect();
    }
  });
});

test('owner can enable E2EE on a legacy server and plaintext forwarding stops', async () => {
  await withTempServer(async ({ url }) => {
    const { server, sessionToken: ownerToken } = await createServer(url);
    assert.deepEqual(server.e2ee, { enabled: false, kid: '' });
    const bobJoin = await joinServer(url, server, 'device-e2ee-legacy-bob', 'Bob');
    const secondChannel = await addTextChannel(url, server, ownerToken, 'random');

    const alice = ioClient(url, { transports: ['websocket'], forceNew: true });
    try {
      await onceConnect(alice);
      const ja = await ack(alice, 'server:join', {
        serverId: server.id, name: 'Owner', deviceId: 'device-e2ee-owner'
      });
      assert.equal(ja.ok, true);
      const textChannel = ja.server.channels.find((channel) => channel.type === 'text');

      const legacySent = await ack(alice, 'server:chat:send', {
        channelId: textChannel.id, text: 'legacy plaintext'
      });
      assert.equal(legacySent.ok, true);

      const rawKey = generateKeyRaw();
      const kid = await keyFingerprint(rawKey);
      const enableBody = JSON.stringify({
        deviceId: 'device-e2ee-legacy-bob', enabled: true, kid
      });

      // A member without manage_settings cannot flip the switch.
      const memberAttempt = await fetch(`${url}/api/servers/${server.id}/e2ee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': bobJoin.sessionToken },
        body: enableBody
      });
      assert.equal(memberAttempt.status, 400);
      assert.equal(
        (await fetch(`${url}/api/servers/${server.id}?deviceId=device-e2ee-owner`)
          .then((response) => response.json())).server.e2ee.enabled,
        false
      );

      // Invalid fingerprints are refused even for the owner.
      const invalid = await fetch(`${url}/api/servers/${server.id}/e2ee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': ownerToken },
        body: JSON.stringify({ deviceId: 'device-e2ee-owner', enabled: true, kid: 'not a kid!' })
      });
      assert.equal(invalid.status, 400);

      const enabledHeard = nextEvent(alice, 'server:e2ee:enabled');
      const enabled = await fetch(`${url}/api/servers/${server.id}/e2ee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': ownerToken },
        body: JSON.stringify({ deviceId: 'device-e2ee-owner', enabled: true, kid })
      });
      assert.equal(enabled.status, 200);
      assert.deepEqual(await enabledHeard, { enabled: true, kid });
      assert.deepEqual((await enabled.json()).server.e2ee, { enabled: true, kid });

      await sleep(750);
      assert.deepEqual(
        await ack(alice, 'server:chat:send', { channelId: textChannel.id, text: 'now leaked' }),
        { ok: false, error: 'encryption-required' }
      );
      assert.deepEqual(
        await ack(alice, 'server:chat:forward', {
          messageId: legacySent.id,
          sourceChannelId: textChannel.id,
          targetChannelId: secondChannel.id
        }),
        { ok: false, error: 'encryption-required' }
      );

      const plaintextUpload = await fetch(
        `${url}/api/servers/${server.id}/upload?channelId=${textChannel.id}`,
        {
          method: 'POST',
          headers: { 'X-Session-Token': ownerToken },
          body: uploadForm(textChannel.id, encoder.encode('plain upload'), 'note.txt', 'text/plain')
        }
      );
      assert.equal(plaintextUpload.status, 400);
      assert.equal((await plaintextUpload.json()).error, 'encryption-required');

      // Turning it off clears the fingerprint; legacy plaintext is allowed again.
      const disabled = await fetch(`${url}/api/servers/${server.id}/e2ee`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': ownerToken },
        body: JSON.stringify({ deviceId: 'device-e2ee-owner', enabled: false, kid: '' })
      });
      assert.equal(disabled.status, 200);
      assert.deepEqual((await disabled.json()).server.e2ee, { enabled: false, kid: '' });
    } finally {
      alice.disconnect();
    }
  });
});
