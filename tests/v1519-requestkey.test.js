import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { io as connectClient } from 'socket.io-client';

import { createHushServer } from '../src/app.js';
import {
  COMMANDS,
  COMMAND_VERSION,
  commandsForScope,
  executeCommand,
  findCommand
} from '../src/commands.js';
import {
  COMMAND_SUGGESTIONS,
  handleLocalCommand
} from '../public/js/chat-commands.js';
import { applyClientCommandAction } from '../public/js/command-actions.js';
import { generateKeyRaw, keyFingerprint } from '../public/js/e2ee.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

function once(socket, event, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

function join(socket, code, name, extra = {}) {
  return new Promise((resolve, reject) => {
    socket.emit('room:join', { code, name, ...extra }, (response) => {
      if (response?.ok) resolve(response);
      else reject(new Error(response?.error || 'join-failed'));
    });
  });
}

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (response) => resolve(response ?? {}));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------- Catalog + executor ---------------- */

test('v15.19 /requestkey is in the catalog for rooms and servers (COMMAND_VERSION 1.4.0)', () => {
  assert.equal(COMMAND_VERSION, '1.4.0');
  const command = findCommand('requestkey');
  assert.ok(command, 'requestkey resolves');
  assert.deepEqual([...command.scope].sort(), ['room', 'server']);
  assert.ok(command.aliases.includes('keyrequest') && command.aliases.includes('getkey'));
  assert.ok(command.summaryEn && command.summaryAr, 'bilingual summary');
  assert.equal(findCommand('keyrequest').name, 'requestkey');
  assert.equal(findCommand('getkey').name, 'requestkey');
  assert.ok(commandsForScope('room').some((c) => c.name === 'requestkey'));
  assert.ok(commandsForScope('server').some((c) => c.name === 'requestkey'));
  assert.ok(COMMANDS.some((c) => c.name === 'requestkey'));
});

test('v15.19 /requestkey executor returns a client action and never key material', () => {
  for (const scope of ['room', 'server']) {
    const result = executeCommand({ text: '/requestkey', scope, lang: 'en' });
    assert.equal(result.ok, true, `${scope} executes`);
    assert.equal(result.action, 'requestkey');
    assert.deepEqual(result.clientAction, { name: 'requestkey' });
    assert.doesNotMatch(result.text, /[A-Za-z0-9_-]{43}/, 'no key-shaped material in chat text');
  }
  const arabic = executeCommand({ text: '/getkey', scope: 'room', lang: 'ar' });
  assert.equal(arabic.ok, true);
  assert.equal(arabic.clientAction.name, 'requestkey');
});

test('v15.19 full /help is not truncated now that the catalog has 42 commands', () => {
  const en = executeCommand({ text: '/help', scope: 'room', lang: 'en' });
  assert.equal(en.ok, true);
  assert.match(en.text, /\/requestkey — Ask the host/, 'last catalog line survives whole');
  assert.ok(en.text.includes('Tip: /help <command> shows usage.'), 'tip line present (no mid-line cut)');
  assert.ok(en.text.endsWith('.'), 'help ends cleanly');
  const ar = executeCommand({ text: '/help', scope: 'server', lang: 'ar' });
  assert.match(ar.text, /\/requestkey —/, 'arabic help lists requestkey');
  assert.ok(ar.text.length <= 2000, 'within the command-text cap');
});

/* ---------------- Client-side handling ---------------- */

test('v15.19 local /requestkey runs before the encrypted gate and maps every status', () => {
  const cases = [
    ['requested', /Key request sent/],
    ['already-unlocked', /already have the encryption key/],
    ['not-encrypted', /no key needed/],
    ['unavailable', /No host or key holder/],
    ['something-else', /No host or key holder/]
  ];
  for (const [code, pattern] of cases) {
    const local = handleLocalCommand({
      text: '/requestkey',
      scope: 'room',
      lang: 'en',
      localOnly: true, // encrypted chat: the command must still hand off
      onRequestKey: () => code
    });
    assert.equal(local.handled, true, code);
    assert.match(local.notice, pattern, code);
    assert.equal(local.text, undefined, 'never sent as a chat message');
  }
  // Without a handler the command degrades to the unavailable notice.
  const bare = handleLocalCommand({ text: '/requestkey', scope: 'server', lang: 'en' });
  assert.equal(bare.handled, true);
  assert.match(bare.notice, /No host or key holder/);
  // Aliases route the same way.
  const alias = handleLocalCommand({
    text: '/getkey', scope: 'room', lang: 'en', onRequestKey: () => 'requested'
  });
  assert.match(alias.notice, /Key request sent/);
});

test('v15.19 client action applies requestKey dep with friendly outcomes', async () => {
  let calls = 0;
  const ok = await applyClientCommandAction(
    { name: 'requestkey' },
    { requestKey: () => { calls += 1; return 'requested'; } }
  );
  assert.equal(calls, 1);
  assert.equal(ok.ok, true);
  assert.match(ok.message, /Key request sent/);

  const missing = await applyClientCommandAction({ name: 'requestkey' }, {});
  assert.equal(missing.ok, false, 'no dep -> unavailable notice, not a crash');

  const locked = await applyClientCommandAction(
    { name: 'requestkey' },
    { requestKey: () => 'not-encrypted' }
  );
  assert.equal(locked.ok, false);
  assert.match(locked.message, /no key needed/);
});

test('v15.19 autocomplete suggestions include /requestkey', () => {
  const suggestion = COMMAND_SUGGESTIONS.find((c) => c.name === 'requestkey');
  assert.ok(suggestion);
  assert.ok(suggestion.aliases.includes('getkey'));
});

/* ---------------- Static wiring ---------------- */

test('v15.19 room + server clients wire the approval-gated hand-off', async () => {
  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /new E2eeKeyExchange\(/, 'room builds a key exchange');
  assert.match(roomJs, /need: 'room:e2ee:need'/, 'room-scoped relay events');
  assert.match(roomJs, /onOfferRequest: \(\{ fromName \}\) => promptHostKeyShare\(fromName\)/, 'host approval gate');
  assert.match(roomJs, /function promptHostKeyShare/, 'host consent dialog');
  assert.match(roomJs, /function requestRoomKey\(\)/, 'request entry point');
  assert.match(roomJs, /requestKey: \(\) => requestRoomKey\(\)/, 'command-action dep');
  assert.match(roomJs, /onRequestKey: \(\) => requestRoomKey\(\)/, 'local command hook');
  assert.match(roomJs, /roomKeyExchange\?\.dispose\(\)/, 'exchange disposed on pagehide');

  const channelJs = await read('public/js/e2ee-channel.js');
  assert.match(channelJs, /if \(this\.onOfferRequest\)/, 'offer waits for approval');
  assert.match(channelJs, /approved = await this\.onOfferRequest/, 'approval awaited before offering');

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /function requestServerKey\(\)/, 'server request entry point');
  assert.match(serverJs, /requestKey: \(\) => requestServerKey\(\)/, 'server command-action dep');
  assert.match(serverJs, /onRequestKey: \(\) => requestServerKey\(\)/, 'server local command hook');

  const libsLog = await read('public/js/libraries-log.js');
  assert.match(libsLog, /lib === 'e2ee'/, 'libraries log labels the e2ee entry');
  assert.match(libsLog, /\{ id: 'e2ee', label:/, 'libraries log has an e2ee filter tab');

  const ui = await read('public/js/i18n/ui.js');
  for (const key of [
    'room.keyShareTitle', 'room.keyShareBody', 'room.keyShareApprove',
    'room.keyShareReject', 'room.keyReceived', 'room.keyShared',
    'room.keyRequestFailed', 'room.someone'
  ]) {
    assert.match(ui, new RegExp(`'${key}':`), `${key} translated (EN+AR)`);
  }
});

/* ---------------- Version pins ---------------- */

test('v15.19 version pins: 15.28.0 everywhere, e2ee 1.1.0 tops the libraries log', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '15.28.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.28\.0'/);
  const changelog = JSON.parse(await read('public/changelog.json'));
  assert.equal(changelog.version, '15.28.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.28\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.28\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3, 'detailed release notes');
  const libs = JSON.parse(await read('public/libraries-changelog.json'));
  assert.equal(libs.version, 'libraries-3.23.0');
  assert.equal(libs.entries[4].library, 'e2ee', 'e2ee entry documents the hand-off (below designer/badges/steam)');
  assert.equal(libs.entries[4].version, '1.1.0');
  assert.match(libs.entries[4].titleEn, /requestkey/);
  assert.equal(libs.entries[4].pointsEn.length, libs.entries[4].pointsAr.length);
  assert.ok(libs.entries[4].ts > libs.entries[5].ts, 'entries remain newest-first');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.28\.0"/);
  const conf = JSON.parse(await read('desktop/src-tauri/tauri.conf.json'));
  assert.equal(conf.version, '15.28.0');
  const sw = await read('public/sw.js');
  assert.match(sw, /hush-shell-v31/, 'SW shell bumped');
});

/* ---------------- Integration: relay ---------------- */

test('v15.19 room:e2ee relay reaches only the host and rejects outsiders', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v1519-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  const code = await hush.rooms.generateUniqueCode();
  const plainCode = await hush.rooms.generateUniqueCode();

  const host = connectClient(url, { transports: ['websocket'], forceNew: true });
  const member = connectClient(url, { transports: ['websocket'], forceNew: true });
  const outsider = connectClient(url, { transports: ['websocket'], forceNew: true });
  t.after(async () => {
    host.close(); member.close(); outsider.close();
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await Promise.all([once(host, 'connect'), once(member, 'connect'), once(outsider, 'connect')]);

  const kid = await keyFingerprint(generateKeyRaw());
  const hostJoined = await join(host, code, 'Hostina', { e2eeKid: kid });
  assert.deepEqual(hostJoined.room.e2ee, { enabled: true, kid });
  await join(member, code, 'LockedOut');

  // The member's need reaches the host only, stamped with the member identity.
  let memberHeardNeed = false;
  member.on('room:e2ee:need', () => { memberHeardNeed = true; });
  const needAtHost = once(host, 'room:e2ee:need');
  const ack = await emitAck(member, 'room:e2ee:need', { kid });
  assert.equal(ack.ok, true);
  const need = await needAtHost;
  assert.equal(need.from, member.id);
  assert.equal(need.fromName, 'LockedOut');
  assert.equal(need.kid, kid);
  await sleep(150);
  assert.equal(memberHeardNeed, false, 'request is never broadcast to the room');

  // The host cannot ask itself.
  const selfAck = await emitAck(host, 'room:e2ee:need', { kid });
  assert.equal(selfAck.ok, false);
  assert.equal(selfAck.error, 'you-are-host');

  // Signaling between room peers is relayed in both directions.
  const offerAtMember = once(member, 'room:e2ee:signal');
  const offerAck = await emitAck(host, 'room:e2ee:signal', {
    to: member.id, kind: 'offer', data: { type: 'offer', sdp: 'v=0 fake-sdp' }
  });
  assert.equal(offerAck.ok, true);
  const offer = await offerAtMember;
  assert.equal(offer.from, host.id);
  assert.equal(offer.kind, 'offer');

  const answerAtHost = once(host, 'room:e2ee:signal');
  const answerAck = await emitAck(member, 'room:e2ee:signal', {
    to: host.id, kind: 'answer', data: { type: 'answer', sdp: 'v=0 fake-answer' }
  });
  assert.equal(answerAck.ok, true);
  assert.equal((await answerAtHost).kind, 'answer');

  // An outsider (never joined) can neither ask nor inject signaling.
  const outsiderNeed = await emitAck(outsider, 'room:e2ee:need', { kid });
  assert.equal(outsiderNeed.ok, false);
  assert.equal(outsiderNeed.error, 'not-in-room');
  const outsiderSignal = await emitAck(outsider, 'room:e2ee:signal', {
    to: host.id, kind: 'offer', data: { type: 'offer', sdp: 'v=0 forged' }
  });
  assert.equal(outsiderSignal.ok, false);
  assert.equal(outsiderSignal.error, 'not-in-room');

  // A member signaling to a socket in a DIFFERENT room is also refused.
  await join(outsider, plainCode, 'Elsewhere');
  let hostHeardForged = false;
  host.on('room:e2ee:signal', () => { hostHeardForged = true; });
  const crossRoom = await emitAck(outsider, 'room:e2ee:signal', {
    to: host.id, kind: 'offer', data: { type: 'offer', sdp: 'v=0 cross-room' }
  });
  assert.equal(crossRoom.ok, false);
  assert.equal(crossRoom.error, 'peer-not-found');
  await sleep(150);
  assert.equal(hostHeardForged, false, 'cross-room signal never delivered');

  // Plaintext rooms refuse the hand-off outright.
  const plainNeed = await emitAck(outsider, 'room:e2ee:need', { kid: '' });
  assert.equal(plainNeed.ok, false);
  assert.equal(plainNeed.error, 'encryption-not-enabled');
});
