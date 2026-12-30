import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { io as ioClient } from 'socket.io-client';

import { createHushServer } from '../src/app.js';
import { SfuManager, SFU_MAX_PRODUCERS_PER_PEER } from '../src/sfu.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

// 1x1 transparent PNG, same fixture as tests/rooms.test.js.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lZ7GAAAAAElFTkSuQmCC',
  'base64'
);

function wavBytes() {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + 8000, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.write('data', 36); header.writeUInt32LE(8000, 40);
  return Buffer.concat([header, Buffer.alloc(8000, 128)]);
}

const onceConnect = (s) => (s.connected ? Promise.resolve() : new Promise((r, j) => { s.once('connect', r); s.once('connect_error', j); }));
const ack = (s, ev, p) => new Promise((resolve) => s.emit(ev, p, (r) => resolve(r)));

function pngForm(extra = {}) {
  const form = new FormData();
  form.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'pixel.png');
  for (const [key, value] of Object.entries(extra)) form.append(key, value);
  return form;
}

/* ---------------- Live-room upload membership ---------------- */

test('v15.28 live rooms require a live participant identity for attachments and sounds', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v1528-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await hush.stop(); await rm(dir, { recursive: true, force: true }); });

  const code = await hush.rooms.generateUniqueCode();
  await hush.rooms.getOrCreate(code);

  // Dormant room (nobody live): the legacy path still works during rollout.
  const dormant = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: pngForm() });
  assert.equal(dormant.status, 201, 'dormant room keeps the transitional legacy upload path');

  // Go live: one socket participant joins with a device id.
  const socket = ioClient(url, { transports: ['websocket'] });
  try {
    await onceConnect(socket);
    const joined = await ack(socket, 'room:join', { code, name: 'Ada', deviceId: 'device-v1528-1' });
    assert.equal(joined.ok, true, JSON.stringify(joined));
    const mineId = joined.self.id;
    assert.equal(hush.rooms.hasLiveParticipants(code), true);
    assert.equal(hush.rooms.hasLiveParticipant(code, { participantId: mineId }), true);
    assert.equal(hush.rooms.hasLiveParticipant(code, { deviceId: 'device-v1528-1' }), true);
    assert.equal(hush.rooms.hasLiveParticipant(code, { participantId: 'not-a-member' }), false);
    assert.equal(hush.rooms.hasLiveParticipant(code, { deviceId: 'device-stranger-9' }), false);
    assert.equal(hush.rooms.hasLiveParticipant(code, {}), false);

    // No identity at all -> 403 not-in-room (file never lands).
    const noId = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: pngForm() });
    assert.equal(noId.status, 403);
    assert.equal((await noId.json()).error, 'not-in-room');

    // Forged identity in the query is refused before multer writes anything.
    const forged = await fetch(`${url}/api/rooms/${code}/upload?participantId=nope-123`, {
      method: 'POST', body: pngForm()
    });
    assert.equal(forged.status, 403);
    assert.equal((await forged.json()).error, 'not-in-room');

    // Correct participant id (query) -> allowed.
    const byParticipant = await fetch(`${url}/api/rooms/${code}/upload?participantId=${encodeURIComponent(mineId)}`, {
      method: 'POST', body: pngForm()
    });
    assert.equal(byParticipant.status, 201);

    // Correct device id (form field) -> allowed via the stored device hash.
    const byDevice = await fetch(`${url}/api/rooms/${code}/upload`, {
      method: 'POST', body: pngForm({ deviceId: 'device-v1528-1' })
    });
    assert.equal(byDevice.status, 201);

    // Soundboard uploads follow the same rule.
    const sndForm = (extra = {}) => {
      const form = new FormData();
      form.append('file', new Blob([wavBytes()], { type: 'audio/wav' }), 'ding.wav');
      form.append('name', 'Ding');
      form.append('emojiId', 'star');
      for (const [key, value] of Object.entries(extra)) form.append(key, value);
      return form;
    };
    const sndNoId = await fetch(`${url}/api/rooms/${code}/soundboard`, { method: 'POST', body: sndForm() });
    assert.equal(sndNoId.status, 403);
    assert.equal((await sndNoId.json()).error, 'not-in-room');

    const sndOk = await fetch(`${url}/api/rooms/${code}/soundboard`, {
      method: 'POST', body: sndForm({ addedById: mineId })
    });
    assert.equal(sndOk.status, 201);
  } finally {
    socket.disconnect();
  }
});

/* ---------------- SFU producer caps ---------------- */

test('v15.28 SFU caps producers per peer and rejects a second producer on the same slot+kind', async () => {
  assert.equal(SFU_MAX_PRODUCERS_PER_PEER, 8);
  const fallback = new SfuManager({ log: { error() {}, warn() {} }, enabled: false, maxProducersPerPeer: 'nope' });
  assert.equal(fallback.maxProducersPerPeer, 8, 'invalid caps fall back to the default ceiling');

  const manager = new SfuManager({ log: { error() {}, warn() {} }, enabled: false, maxProducersPerPeer: 2 });
  assert.equal(manager.maxProducersPerPeer, 2);

  let seq = 0;
  const sent = [];
  const sendTransport = {
    closed: false,
    produce: async ({ kind, appData }) => {
      seq += 1;
      const producer = {
        id: `producer-${seq}`,
        kind,
        appData,
        closed: false,
        on() {},
        observer: { on() {} }
      };
      sent.push(producer);
      return producer;
    }
  };
  const session = {
    sendTransport,
    recvTransport: { closed: false },
    producers: new Map(),
    consumers: new Map(),
    consumerByProducer: new Map()
  };
  manager.rooms.set('room:V1528A', { id: 'room:V1528A', peers: new Map([['peer-1', session]]) });

  const first = await manager.produce('room:V1528A', 'peer-1', { kind: 'audio', rtpParameters: {}, appData: { slot: 'audio' } });
  assert.equal(first.id, 'producer-1');

  // Same slot + kind again: duplicate, even below the cap.
  await assert.rejects(
    manager.produce('room:V1528A', 'peer-1', { kind: 'audio', rtpParameters: {}, appData: { slot: 'audio' } }),
    /sfu-duplicate-producer/
  );

  // A different slot fills the peer to the cap.
  const second = await manager.produce('room:V1528A', 'peer-1', { kind: 'video', rtpParameters: {}, appData: { slot: 'camera' } });
  assert.equal(second.id, 'producer-2');

  // At the cap any further producer is refused before the duplicate check.
  await assert.rejects(
    manager.produce('room:V1528A', 'peer-1', { kind: 'audio', rtpParameters: {}, appData: { slot: 'playAudio' } }),
    /sfu-producer-limit/
  );
  assert.equal(sent.length, 2, 'refused produces never reach the transport');

  // Closed producers are pruned first, freeing their slot+kind again.
  first.closed = true;
  const third = await manager.produce('room:V1528A', 'peer-1', { kind: 'audio', rtpParameters: {}, appData: { slot: 'audio' } });
  assert.equal(third.id, 'producer-3');
  assert.equal(session.producers.has('producer-1'), false, 'closed producer pruned from the session');
});

/* ---------------- App-acquisition surfaces inside the app ---------------- */

test('v15.28 app-acquisition surfaces hide inside the desktop app only', async () => {
  const prompt = await read('public/js/app-prompt.js');
  assert.match(prompt, /export function hideAppAcquisitionSurfaces/);
  assert.match(prompt, /\[data-hide-in-app\]/);
  assert.match(prompt, /data-bar-action="download"/);
  assert.match(prompt, /\[data-pwa-install\]/);
  assert.match(prompt, /\[data-desktop-download\]/);
  assert.match(prompt, /\[data-app-download\]/);
  assert.match(prompt, /if \(!inDesktopApp\(\)\) return false;/, 'browser visits keep every surface');

  for (const rel of ['public/js/landing.js', 'public/js/room.js', 'public/js/server.js']) {
    const js = await read(rel);
    assert.match(js, /hideAppAcquisitionSurfaces\(\)/, `${rel} hides acquisition surfaces`);
  }

  const index = await read('public/index.html');
  assert.match(index, /href="#desktop" data-hide-in-app/, 'nav link to the desktop section hides in-app');
  assert.match(index, /id="desktop" data-hide-in-app/, 'desktop section hides in-app');

  const roomHtml = await read('public/room.html');
  assert.match(roomHtml, /id="invite-app-link" href="#" data-hide-in-app hidden/, 'invite app link hides in-app');

  // The classic PWA script carries its own desktop guard for non-module pages.
  const pwa = await read('public/js/pwa.js');
  assert.match(pwa, /function inDesktopApp\(\)/);
  assert.match(pwa, /__HUSH_DESKTOP__/);
  assert.match(pwa, /hush:desktop/);
  assert.match(pwa, /beforeinstallprompt/);
  assert.match(pwa, /node\.remove\(\)/, 'install buttons are removed inside the app');

  // The in-app updater is deliberately NOT an acquisition surface.
  const updater = await read('public/js/app-update.js');
  assert.match(updater, /export function initAppUpdate/, 'desktop updater stays wired');

  // Tour copy no longer advertises opening in the desktop app.
  const onboarding = await read('public/js/onboarding.js');
  assert.doesNotMatch(onboarding, /open it in the desktop app when installed/);
  assert.doesNotMatch(onboarding, /عند تثبيته/);

  // Room client proves live membership on every upload flavour.
  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /body\.append\('participantId', state\.selfId/);
  assert.match(roomJs, /body\.append\('deviceId', state\.deviceId/);
  assert.match(roomJs, /case 'not-in-room':\s*\n\s*return 'error\.notInRoom';/);
});

/* ---------------- Version pins ---------------- */

test('v15.28 version pins: 15.28.0 everywhere, shell v31, libraries log untouched', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.28.0');
  assert.match(await read('src/constants.js'), /export const HUSH_VERSION = '15\.28\.0';/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.28.0');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /^version = "15\.28\.0"$/m);
  assert.match(await read('public/sw.js'), /const CACHE_VERSION = 'hush-shell-v31';/);

  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.28.0');
  assert.equal(changelog.entries[0].ts, 1798240000000);
  assert.match(changelog.entries[0].titleEn, /^v15\.28\.0:/);
  assert.match(changelog.entries[0].titleAr, /^v15\.28\.0:/);
  assert.equal(changelog.entries[0].kind, 'feature');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  assert.match(changelog.entries[1].titleEn, /^v15\.27\.0:/, 'previous entry retained below');

  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0', 'no library changes this batch');
  assert.equal(libs.entries[0].library, 'designer');
  assert.equal(libs.entries[0].version, '1.3.0');
});
