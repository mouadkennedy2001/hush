import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHushServer } from '../src/app.js';
import { FeedbackStore } from '../src/feedback.js';
import { createAccountService } from '../src/accounts.js';
import { LocalAccountStore, emptyAccountState } from '../src/account-store.js';
import { normalizeStoredMessage } from '../src/rooms.js';
import { ServerManager, cleanImageUrl, normalizeServerCustomSound } from '../src/servers.js';
import { executeCommand, MIN_REMIND_MS } from '../src/commands.js';
import { io as ioClient } from 'socket.io-client';

import { generateRoomPassword } from '../public/js/dice-password.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const tmpDir = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const PUB = 'A'.repeat(88);
const PUB_B = 'B'.repeat(88);
const PASSWORD = 'sup3r-secret-password';

/* ---------------- feedback admin trusted bypass ---------------- */

test('v15.24 feedback admin: client-supplied trusted flag cannot bypass the token', async (t) => {
  const dir = await tmpDir('hush-1524-feedback-');
  const store = new FeedbackStore({
    dataDir: path.join(dir, 'data'),
    adminToken: 's3cret-token',
    log: { warn() {}, error() {} }
  });
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    feedbackStore: store
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${address.port}`;

  // Pre-fix this returned 200: the route spread the client body (with
  // trusted:true) into FeedbackStore.admin(), skipping the token check.
  const forged = await fetch(`${url}/api/feedback/admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trusted: true, action: 'run-maintenance' })
  });
  assert.equal(forged.status, 403, 'trusted:true from a client must not authenticate');

  const noToken = await fetch(`${url}/api/feedback/admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'run-maintenance' })
  });
  assert.equal(noToken.status, 403, 'no token stays forbidden');

  const authed = await fetch(`${url}/api/feedback/admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Feedback-Token': 's3cret-token' },
    body: JSON.stringify({ action: 'run-maintenance' })
  });
  assert.equal(authed.status, 200, 'real header token still works');

  // The internal server-side caller (admin panel) keeps its trusted path.
  const internal = await store.admin({ trusted: true, action: 'run-maintenance' });
  assert.equal(internal.ok, true, 'server-side trusted caller unaffected');
});

/* ---------------- device rebind / resurrection guard ---------------- */

test('v15.24 upsertDevice: cross-account rebind and revoked resurrection are refused', async (t) => {
  const dir = await tmpDir('hush-1524-rebind-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} } });
  await accounts.init();

  const a = await accounts.register({
    email: 'a@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });
  assert.equal(a.device.accountId, a.account.id);

  // Attacker registers their OWN account but presents victim device id+fp.
  const b = await accounts.register({
    email: 'b@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_B, publicKey: PUB_B, baseUrl: 'https://hush.test'
  });
  assert.equal(b.device.accountId, a.account.id, 'device record must stay bound to its original account');
  assert.equal(b.device.publicKey, PUB, 'victim device key must not be replaced cross-account');

  // Revoked by the owner: attacker login must not resurrect it...
  await accounts.revokeDevice(a.account.id, 'device-owner-1');
  const bLogin = await accounts.login({
    email: 'b@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_B, publicKey: PUB_B
  });
  assert.equal(bLogin.device.revoked, true, 'cross-account login must not un-revoke');
  assert.equal(bLogin.device.accountId, a.account.id);

  // ...but the owner's own sign-in still re-registers their device.
  const aLogin = await accounts.login({
    email: 'a@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_A, publicKey: PUB
  });
  assert.equal(aLogin.device.revoked, false, 'same-account sign-in re-registers');
  assert.equal(aLogin.device.accountId, a.account.id);
});

/* ---------------- guest fingerprint hijack ---------------- */

test('v15.24 guest keys: a fingerprint cannot be re-registered to another device', async (t) => {
  const dir = await tmpDir('hush-1524-fp-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} } });
  await accounts.init();

  await accounts.register({
    email: 'owner@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });
  await accounts.registerGuestDeviceKey({ deviceId: 'device-guest-1', fingerprint: FP_B, publicKey: PUB_B });

  // Guest fingerprint takeover (getDeviceKey prefers guestKeys entries).
  await assert.rejects(
    () => accounts.registerGuestDeviceKey({ deviceId: 'device-attacker-1', fingerprint: FP_B, publicKey: PUB }),
    (e) => e.code === 'device-key-conflict',
    'guest fingerprint owned by another device must conflict'
  );
  // Account fingerprint claimed by a fresh guest device.
  await assert.rejects(
    () => accounts.registerGuestDeviceKey({ deviceId: 'device-attacker-2', fingerprint: FP_A, publicKey: PUB_B }),
    (e) => e.code === 'device-key-conflict',
    'account fingerprint must conflict for guest registration'
  );
  // The legitimate owner device re-registering its own fingerprint is fine.
  const again = await accounts.registerGuestDeviceKey({ deviceId: 'device-guest-1', fingerprint: FP_B, publicKey: PUB_B });
  assert.equal(again.deviceId, 'device-guest-1');
});

/* ---------------- account store save serialization ---------------- */

test('v15.24 LocalAccountStore: overlapping saves persist the latest state', async (t) => {
  const dir = await tmpDir('hush-1524-savechain-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const state = emptyAccountState();
  const store = new LocalAccountStore({ dataDir: dir, log: { warn() {} }, state });
  await store.init();

  const saves = [];
  for (let i = 0; i < 20; i += 1) {
    state.accounts[`acc-${i}`] = { id: `acc-${i}` };
    saves.push(store.save());
  }
  await Promise.all(saves);
  const saved = JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8'));
  assert.equal(Object.keys(saved.accounts).length, 20, 'no intermediate snapshot overwrote the final state');

  const src = await read('src/account-store.js');
  assert.equal((src.match(/_saveChain/g) || []).length >= 4, true, 'both stores chain their saves');
  assert.match(src, /localInstance/, 'factory reuses one local store instance (chain survives)');
});

/* ---------------- stored attachment budgets ---------------- */

test('v15.24 stored room attachments: per-type budget instead of flat 8 MB', () => {
  const code = 'ABCD1234';
  const base = { id: 'm1', text: 'hi', authorId: 'u1' };
  const video50 = normalizeStoredMessage({
    ...base,
    attachment: { url: `/uploads/${code}/clip.mp4`, name: 'clip.mp4', mime: 'video/mp4', size: 50 * 1024 * 1024 }
  }, code);
  assert.ok(video50.attachment, 'stored 50 MB video survives reload');

  const image9 = normalizeStoredMessage({
    ...base,
    attachment: { url: `/uploads/${code}/shot.png`, name: 'shot.png', mime: 'image/png', size: 9 * 1024 * 1024 }
  }, code);
  assert.equal(image9.attachment, null, 'stored 9 MB image still dropped (8 MB budget)');

  const video101 = normalizeStoredMessage({
    ...base,
    attachment: { url: `/uploads/${code}/clip.mp4`, name: 'clip.mp4', mime: 'video/mp4', size: 101 * 1024 * 1024 }
  }, code);
  assert.equal(video101.attachment, null, 'over-budget video still dropped');

  const traversal = normalizeStoredMessage({
    ...base,
    attachment: { url: `/uploads/${code}/%2e%2e/secret.mp4`, name: 'x.mp4', mime: 'video/mp4', size: 100 }
  }, code);
  assert.equal(traversal.attachment, null, 'encoded traversal still dropped');
});

test('v15.24 stored server attachments: per-type budget + encoded traversal', async (t) => {
  const dir = await tmpDir('hush-1524-srvatt-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const dataDir = path.join(dir, 'data');
  const managers = new ServerManager({ dataDir, uploadsDir: path.join(dir, 'uploads'), log: { warn() {} } });
  await managers.init();
  const server = await managers.create({ name: 'Srv', ownerName: 'Owner', ownerDeviceId: 'device-owner-1' });
  assert.ok(server?.id, 'server created');
  const channel = server.channels.find((c) => c.type === 'text');
  assert.ok(channel?.id, 'text channel exists');

  const chatDir = path.join(dataDir, 'server-chats', server.id, channel.id);
  await mkdir(chatDir, { recursive: true });
  const att = (name, mime, size, file) => ({ url: `/uploads/server-${server.id}/${channel.id}/${file}`, name, mime, size });
  await writeFile(path.join(chatDir, 'messages.json'), JSON.stringify([
    { id: 'm-video', text: 'v', attachment: att('clip.mp4', 'video/mp4', 20 * 1024 * 1024, 'clip.mp4') },
    { id: 'm-image9', text: 'i', attachment: att('shot.png', 'image/png', 9 * 1024 * 1024, 'shot.png') },
    { id: 'm-trav', text: 't', attachment: { url: `/uploads/server-${server.id}/${channel.id}/%2e%2e%2fsecret.mp4`, name: 'x.mp4', mime: 'video/mp4', size: 10 } }
  ]), 'utf8');

  const messages = await managers.loadMessages(server.id, channel.id);
  const byId = Object.fromEntries(messages.map((m) => [m.id, m]));
  assert.ok(byId['m-video']?.attachment, 'stored 20 MB server video survives reload');
  assert.equal(byId['m-image9']?.attachment, null, 'stored 9 MB server image dropped');
  assert.equal(byId['m-trav']?.attachment, null, 'encoded-traversal server attachment dropped');
});

test('v15.24 servers validators: encoded traversal rejected in icon/image/sound URLs', () => {
  const prefix = '/uploads/server-srv_x/board/';
  assert.equal(cleanImageUrl(`${prefix}%2e%2e/secret.png`, prefix), '');
  assert.equal(cleanImageUrl(`${prefix}cover.png`, prefix), `${prefix}cover.png`);
  const sound = normalizeServerCustomSound({
    id: 's1', name: 'Ping', url: `${prefix}%2e%2e%2fpwn.mp3`, size: 100, mime: 'audio/mpeg'
  }, 'srv_x');
  assert.equal(sound, null, 'encoded traversal in custom sound url rejected');
});

/* ---------------- /remind minimum ---------------- */

test('v15.24 /remind: MIN_REMIND_MS enforced at parse time', () => {
  const before = Date.now();
  const tiny = executeCommand({ text: '/remind 1s stretch', selfName: 'Jon' });
  assert.equal(tiny.ok, true);
  assert.equal(tiny.action, 'remind');
  assert.ok(tiny.remindAt - before >= MIN_REMIND_MS - 50, `1s remind clamped to >= ${MIN_REMIND_MS}ms (got ${tiny.remindAt - before})`);

  const normal = executeCommand({ text: '/remind 10m stand up', selfName: 'Jon' });
  assert.ok(normal.remindAt - before >= 10 * 60_000 - 50, 'normal durations unchanged');
  assert.ok(normal.remindAt - before <= 10 * 60_000 + 1000);
});

/* ---------------- stale server membership (socket) ---------------- */

function onceConnect(socket) {
  return socket.connected
    ? Promise.resolve()
    : new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
      });
}
const emitAck = (socket, event, payload) => new Promise((resolve) => {
  socket.emit(event, payload, (res) => resolve(res ?? {}));
});
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('v15.24 stale membership: kicked member loses tempRoom delete + activity fan-out', async (t) => {
  const dir = await tmpDir('hush-1524-stale-');
  const hush = await createHushServer({
    port: 0, host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads')
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${address.port}`;

  const createdRes = await fetch(`${url}/api/servers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'StaleTest', ownerName: 'Owner', ownerDeviceId: 'device-owner-77', iconEmojiId: 'star' })
  });
  assert.equal(createdRes.status, 201);
  const { server } = await createdRes.json();
  assert.ok(server?.id && server?.inviteCode, 'server + invite created');

  const owner = ioClient(url, { transports: ['websocket'], forceNew: true });
  const member = ioClient(url, { transports: ['websocket'], forceNew: true });
  t.after(() => { owner.disconnect(); member.disconnect(); });
  await Promise.all([onceConnect(owner), onceConnect(member)]);

  const jo = await emitAck(owner, 'server:join', { serverId: server.id, name: 'Owner', deviceId: 'device-owner-77' });
  assert.equal(jo.ok, true, 'owner joins');
  const jm = await emitAck(member, 'server:join', {
    serverId: server.id, name: 'Mem', deviceId: 'device-member-77', inviteCode: server.inviteCode
  });
  assert.equal(jm.ok, true, 'member joins via invite');

  const created = await emitAck(member, 'server:tempRoom:create', { name: 'mem room' });
  assert.equal(created.ok, true, 'member creates a temp room while a member');
  const roomId = created.room.id;
  assert.ok(roomId, 'temp room id returned');

  // Owner kicks the member (data layer). The member socket still holds its
  // stale serverMembership closure — the exact pre-fix gap.
  const kicked = await hush.servers.kick(server.id, 'device-owner-77', 'device-member-77');
  assert.equal(kicked, true, 'kick applied');

  const del = await emitAck(member, 'server:tempRoom:delete', { roomId });
  assert.equal(del.ok, false, 'kicked member cannot delete temp rooms');
  assert.equal(del.error, 'not-member');

  // Activity fan-out must also stop for the stale membership.
  let heard = false;
  owner.on('server:activity:updated', () => { heard = true; });
  await emitAck(member, 'activity:update', {
    activity: { name: 'Valorant', platform: 'pc', source: 'detected', startedAt: Date.now() - 1000 }
  });
  await wait(700);
  assert.equal(heard, false, 'kicked member activity is not broadcast');
});

/* ---------------- client units ---------------- */

test('v15.24 dice passwords fail closed without a CSPRNG', async () => {
  const src = await read('public/js/dice-password.js');
  assert.doesNotMatch(src, /Math\.random\s*\(/, 'no Math.random() call anywhere in the generator (comments may name it)');
  assert.match(src, /secure-random-unavailable/, 'missing CSPRNG throws internally');

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    assert.equal(generateRoomPassword(), '', 'no CSPRNG -> empty result, never a weak password');
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
  }
  assert.match(generateRoomPassword(), /^[a-z]+-[a-z]+-\d{2}-[a-z]+$/, 'CSPRNG restored -> normal passwords');
});

/* ---------------- wiring guards ---------------- */

test('v15.24 wiring: gif generations, preview revoke, designer sanitize, youtube sandbox', async () => {
  const gif = await read('public/js/gif-panel.js');
  assert.match(gif, /nextContainerGeneration\(container\)/, 'renderMine takes a container generation');
  assert.match(gif, /isCurrentContainerGeneration\(container, seq\)/, 'renderMine re-checks after awaits');
  assert.match(gif, /addEventListener\('close'[\s\S]{0,300}revokeObjectURL\(previewUrl\)/, 'sticker preview URL revoked on dialog close');

  const designer = await read('public/js/designer.js');
  assert.match(designer, /function sanitizeImportedState/, 'import sanitizer exists');
  assert.match(designer, /\^#\[0-9a-f\]\{6\}\$/, 'hex-only color validation on import');
  assert.match(designer, /state = sanitizeImportedState\(sourceState\)/, 'import path sanitizes before use');

  const media = await read('public/js/media-play.js');
  assert.match(media, /iframe\.sandbox =/, 'youtube iframe sandboxed');
  assert.match(media, /\^\[\\w-\]\{6,20\}\$/, 'relayed youtubeId shape-validated');
});

test('v15.24 wiring: thumbnails, typing throttle, toneFor guard, session room password', async () => {
  for (const rel of ['public/js/room.js', 'public/js/server.js']) {
    const src = await read(rel);
    assert.match(src, /safeMediaUrl\(sound\.imageUrl\)/, `${rel} thumbnail scheme-checked`);
    assert.match(src, /img\.referrerPolicy = 'no-referrer'/, `${rel} thumbnail referrer suppressed`);
  }

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /if \(!state\.typingActive\) \{\s*\n?\s*state\.typingActive = true;\s*\n?\s*state\.socket\.emit\('server:typing'/, 'server typing emitted once per burst like room.js');

  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /const value = String\(id \?\? ''\);/, 'toneFor tolerates missing ids');
  assert.match(roomJs, /sessionStorage\.getItem\(roomPassKey\(\)\)/, 'room password read from sessionStorage');
  assert.doesNotMatch(roomJs, /localStorage\.setItem\(roomPassKey/, 'room password no longer persisted in localStorage');
});

test('v15.24 wiring: landing polls guarded, fetchServers signal, log dialogs cached', async () => {
  const landing = await read('public/js/landing.js');
  assert.match(landing, /statsInFlight/, 'stats poll single-flight');
  assert.match(landing, /serversInFlight/, 'servers poll single-flight');
  assert.equal((landing.match(/AbortSignal\.timeout\(/g) || []).length, 2, 'both polls time-bounded');

  const servers = await read('public/js/servers.js');
  assert.match(servers, /export async function fetchServers\(signal\)/, 'fetchServers accepts an abort signal');

  for (const rel of ['public/js/changelog.js', 'public/js/libraries-log.js']) {
    const src = await read(rel);
    assert.match(src, /entriesCache/, `${rel} caches entries`);
    assert.match(src, /if \(seq !== renderSeq\) return;/, `${rel} render generation guard`);
  }
});

test('v15.24 wiring: tombstone bound, quota invalidation, feedback read limiter, admin ban eviction, desktop guard', async () => {
  const servers = await read('src/servers.js');
  assert.match(servers, /#tombstone\(key\)/, 'tombstone helper exists');
  assert.match(servers, /set\.size > 5000/, 'tombstone set pruned at cap');

  const app = await read('src/app.js');
  assert.match(app, /quotaCache\.delete\(key\)/, 'upload quota cache invalidated after persist');
  assert.match(app, /feedbackReadLimit/, 'GET /api/feedback rate limited');

  const admin = await read('src/admin.js');
  assert.match(admin, /socket\.data\?\.serverDeviceId === deviceId/, 'admin ban targets the banned device sockets');
  assert.match(admin, /socket\.disconnect\?\.\(true\)/, 'admin ban evicts live sockets');

  const realtime = await read('src/realtime.js');
  assert.match(realtime, /server:soundboard:deleteCustom[\s\S]{0,1200}not-member/, 'soundboard deleteCustom checks fresh membership');

  const desktop = await read('desktop/src/main.js');
  assert.match(desktop, /var navigating = false;/, 'navigate() re-entrancy guard');
  assert.doesNotMatch(desktop, /\.replace\('%v'/, 'dead %v replace removed');
});

test('v15.24 css/html: corrupt guard blocks gone, accept lists complete', async () => {
  for (const rel of ['public/css/room.css', 'public/css/server.css']) {
    const css = await read(rel);
    assert.doesNotMatch(css, /\?\?\?/, `${rel} has no corrupt guard rule`);
    assert.doesNotMatch(css, /data-guard=/, `${rel} dead guard attribute rule removed`);
  }
  for (const rel of ['public/room.html', 'public/server.html']) {
    const html = await read(rel);
    assert.match(html, /id="file-input"[^>]*accept="[^"]*\.html[^"]*\.htm[^"]*\.json[^"]*\.log/, `${rel} chat accept includes server text types`);
    assert.match(html, /id="board-[^"]*" accept="[^"]*\.oga/, `${rel} sound accept includes .oga`);
  }
});

/* ---------------- version pins ---------------- */

test('v15.24 version pins: 15.24.0 everywhere, shell v27, libraries log untouched', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.24.0');
  assert.match(await read('src/constants.js'), /HUSH_VERSION = '15\.24\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.24.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.24\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.24\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].kind, 'feature');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  assert.match(changelog.entries[1].titleEn, /^v15\.23\.0:/, 'previous entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.22.0', 'no library changes this batch');
  assert.equal(libs.entries[0].library, 'designer');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.24\.0"/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.24.0');
  assert.match(await read('public/sw.js'), /hush-shell-v27/, 'SW shell bumped');
});
