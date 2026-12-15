import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile, utimes, access, readdir, rename } from 'node:fs/promises';
import { createHash, createHmac } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RoomManager, hasPathTraversal } from '../src/rooms.js';
import { createAccountService } from '../src/accounts.js';
import { LocalAccountStore, SupabaseAccountStore, emptyAccountState } from '../src/account-store.js';
import { LocalHushStoreStore } from '../src/store-store.js';
import { AdminAuth, BUILT_IN_ADMIN_KEY_HASH } from '../src/admin-auth.js';
import { fetchSteamPlayerCounts } from '../src/steam.js';
import { createHushServer } from '../src/app.js';
import { io as ioClient } from 'socket.io-client';

import { safeMediaUrl } from '../public/js/media-play.js';
import { generateRoomPassword, isValidRoomPassword } from '../public/js/dice-password.js';
import { lookupSteamAppId, fetchPlayerCount } from '../public/js/game-art.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const tmpDir = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const PUB = 'A'.repeat(88);
const PUB_B = 'B'.repeat(88);
const PASSWORD = 'sup3r-secret-password';

/* ---------------- rooms purge scoping (data-loss fix) ---------------- */

test('v15.23 purge: only <ROOMCODE>.json histories are purged, shared data files survive', async (t) => {
  const dir = await tmpDir('hush-1523-purge-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const dataDir = path.join(dir, 'data');
  const uploadsDir = path.join(dir, 'uploads');
  const rooms = new RoomManager({ dataDir, uploadsDir, historyTtlMs: 60_000, log: { warn() {} } });
  await rooms.init();

  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const mk = async (name, content) => {
    const file = path.join(dataDir, name);
    await writeFile(file, content, 'utf8');
    await utimes(file, old, old);
    return file;
  };
  const accountFile = await mk('accounts.json', '{"accounts":{}}');
  const storeFile = await mk('hush-store.json', '{"catalog":[]}');
  const feedbackFile = await mk('feedback.json', '{"suggestions":[]}');
  const serversFile = await mk('servers.json', '{"servers":{}}');
  const roomFile = await mk('ABCD1234.json', '{"code":"ABCD1234","messages":[]}');
  // A room upload dir that must be removed together with its room file.
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(uploadsDir, 'ABCD1234'), { recursive: true });
  await writeFile(path.join(uploadsDir, 'ABCD1234', 'x.png'), 'x');

  await rooms.cleanup();

  assert.ok(await exists(accountFile), 'accounts.json must survive the purge');
  assert.ok(await exists(storeFile), 'hush-store.json must survive the purge');
  assert.ok(await exists(feedbackFile), 'feedback.json must survive the purge');
  assert.ok(await exists(serversFile), 'servers.json must survive the purge');
  assert.equal(await exists(roomFile), false, 'stale room history is purged');
  assert.equal(await exists(path.join(uploadsDir, 'ABCD1234')), false, 'purged room uploads are removed');
});

/* ---------------- encoded traversal ---------------- */

test('v15.23 hasPathTraversal: %-encoded traversal is detected', () => {
  assert.equal(hasPathTraversal('/uploads/ABCD/%2e%2e/board/x.mp3'), true);
  assert.equal(hasPathTraversal('/uploads/ABCD/%2E%2E/board/x.mp3'), true);
  assert.equal(hasPathTraversal('/uploads/ABCD/../board/x.mp3'), true);
  assert.equal(hasPathTraversal('/uploads/ABCD/%5c..%5cx.mp3'), true);
  assert.equal(hasPathTraversal('/uploads/ABCD\\x.mp3'), true);
  assert.equal(hasPathTraversal('/uploads/ABCD/board/x.mp3'), false);
  assert.equal(hasPathTraversal('/uploads/ABCD/my..file.mp3'), true, 'any ".." after decode is rejected');
});

/* ---------------- chat:pin is host-only ---------------- */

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

test('v15.23 chat:pin: non-host is denied, host still pins', async (t) => {
  const dir = await tmpDir('hush-1523-pin-');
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
  const alice = ioClient(url, { transports: ['websocket'] });
  const bob = ioClient(url, { transports: ['websocket'] });
  t.after(() => { alice.disconnect(); bob.disconnect(); });

  await Promise.all([onceConnect(alice), onceConnect(bob)]);
  await Promise.all([
    emitAck(alice, 'room:join', { code: 'PIN1523', name: 'Alice' }),
    emitAck(bob, 'room:join', { code: 'PIN1523', name: 'Bob' })
  ]);

  const got = new Promise((resolve) => bob.once('chat:message', resolve));
  await emitAck(alice, 'chat:send', { text: 'pin me', attachment: null });
  const message = await got;

  // Bob (member, not host) must NOT be able to pin.
  const denied = await emitAck(bob, 'chat:pin', { messageId: message.id });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'not-admin');

  // The host still can, and the room sees it.
  const pinned = new Promise((resolve) => bob.once('chat:pinned', resolve));
  await emitAck(alice, 'chat:pin', { messageId: message.id });
  assert.equal((await pinned).pinnedMessageId, message.id);
});

/* ---------------- guest device-key guard ---------------- */

test('v15.23 guest device keys cannot hijack account devices or resurrect revoked ones', async (t) => {
  const dir = await tmpDir('hush-1523-guestkey-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} } });
  await accounts.init();

  const registered = await accounts.register({
    email: 'owner@example.com', password: PASSWORD, deviceId: 'device-owner-1',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });

  // The device now belongs to an account: the unauthenticated guest path
  // must not replace its key/fingerprint.
  await assert.rejects(
    () => accounts.registerGuestDeviceKey({ deviceId: 'device-owner-1', fingerprint: FP_B, publicKey: PUB_B }),
    (e) => e.code === 'device-key-conflict'
  );

  // A fresh guest device still registers fine.
  const guest = await accounts.registerGuestDeviceKey({ deviceId: 'device-guest-1', fingerprint: FP_B, publicKey: PUB_B });
  assert.equal(guest.deviceId, 'device-guest-1');

  // Revoking the account device must not be undoable via the guest path.
  await accounts.revokeDevice(registered.account.id, 'device-owner-1');
  await assert.rejects(
    () => accounts.registerGuestDeviceKey({ deviceId: 'device-owner-1', fingerprint: FP_B, publicKey: PUB_B }),
    (e) => e.code === 'device-key-conflict',
    'revoked device stays revoked against guest re-registration'
  );
});

/* ---------------- admin session secret ---------------- */

test('v15.23 admin tokens: not forgeable from the public built-in hash, random per process', async () => {
  const a = new AdminAuth({ env: {} });
  const { token } = a.issueToken();
  assert.equal(a.verifyToken(token).ok, true, 'own token verifies');

  const b = new AdminAuth({ env: {} });
  assert.equal(b.verifyToken(token).ok, false, 'a second process (fresh random secret) rejects it');

  // The old derivation: sha256("hush-admin:" + BUILT_IN_ADMIN_KEY_HASH) is
  // computable by anyone with the source — forged tokens must fail.
  const legacySecret = createHash('sha256').update(`hush-admin:${BUILT_IN_ADMIN_KEY_HASH}`).digest();
  const exp = Date.now() + 60 * 60 * 1000;
  const sig = createHmac('sha256', legacySecret).update(`v1.${exp}`).digest('base64url');
  assert.equal(a.verifyToken(`v1.${exp}.${sig}`).ok, false, 'legacy-derived forgery rejected');
});

test('v15.23 admin tokens: shared HUSH_ADMIN_SESSION_SECRET verifies across instances', () => {
  const env = { HUSH_ADMIN_SESSION_SECRET: 'shared-test-secret' };
  const a = new AdminAuth({ env });
  const b = new AdminAuth({ env });
  const { token } = a.issueToken();
  assert.equal(b.verifyToken(token).ok, true);
});

/* ---------------- local account store quarantine + safe concurrent saves ---------------- */

test('v15.23 LocalAccountStore: corrupt file is quarantined, not overwritten', async (t) => {
  const dir = await tmpDir('hush-1523-acctstore-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'accounts.json');
  await writeFile(file, '{"broken":', 'utf8');

  const state = emptyAccountState();
  const store = new LocalAccountStore({ dataDir: dir, log: { warn() {} }, state });
  await store.init();

  const quarantined = (await readdir(dir)).filter((n) => n.startsWith('accounts.json.corrupt-'));
  assert.equal(quarantined.length, 1, 'corrupt file quarantined');
  assert.equal(await readFile(path.join(dir, quarantined[0]), 'utf8'), '{"broken":', 'original bytes preserved');

  await store.save();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.accounts), []);
});

test('v15.23 LocalAccountStore: overlapping saves cannot corrupt the file', async (t) => {
  const dir = await tmpDir('hush-1523-acctsave-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const store = new LocalAccountStore({ dataDir: dir, log: { warn() {} }, state: emptyAccountState() });
  await store.init();
  store.state.accounts['acc-1'] = { id: 'acc-1' };
  await Promise.all([store.save(), store.save(), store.save()]);
  const saved = JSON.parse(await readFile(path.join(dir, 'accounts.json'), 'utf8'));
  assert.equal(saved.accounts['acc-1'].id, 'acc-1');
});

/* ---------------- Supabase account deletion sync ---------------- */

class FakeSupabaseWithDelete {
  constructor({ withDelete = true } = {}) {
    this.withDelete = withDelete;
    this.tables = {
      hush_account_profiles: new Map(),
      hush_account_sessions: new Map(),
      hush_account_devices: new Map(),
      hush_account_email_tokens: new Map()
    };
  }

  from(table) {
    const self = this;
    const keyOf = (r) => r.user_id || r.token_hash || r.device_id;
    const builder = {
      select() { return builder; },
      limit() { return Promise.resolve({ data: [...self.tables[table].values()].map((r) => ({ ...r })), error: null }); },
      async upsert(newRows) {
        for (const row of newRows) self.tables[table].set(keyOf(row), { ...row });
        return { data: null, error: null };
      }
    };
    if (self.withDelete) {
      builder.delete = () => ({
        in(column, values) {
          for (const [key, row] of [...self.tables[table].entries()]) {
            if (values.includes(row[column])) self.tables[table].delete(key);
          }
          return Promise.resolve({ data: null, error: null });
        }
      });
    }
    return builder;
  }
}

const PROFILE_UUID = '11111111-2222-4333-8444-555555555555';
const SESSION_HASH = 'a'.repeat(64);

function seededFake(options) {
  const fake = new FakeSupabaseWithDelete(options);
  fake.tables.hush_account_profiles.set(PROFILE_UUID, {
    user_id: PROFILE_UUID, email: 'seed@example.com', password_hash: '', external: 'supabase',
    key_epoch: 1, created_at: new Date().toISOString(), email_verified_at: null
  });
  fake.tables.hush_account_sessions.set(SESSION_HASH, {
    token_hash: SESSION_HASH, user_id: PROFILE_UUID, device_id: 'dev-seed',
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600000).toISOString(), revoked_at: null
  });
  return fake;
}

test('v15.23 SupabaseAccountStore: rows removed locally are deleted remotely (no resurrection)', async () => {
  const fake = seededFake();
  const store = new SupabaseAccountStore({ client: fake, log: { warn() {} }, state: emptyAccountState() });
  await store.init();
  assert.ok(store.state.sessions[SESSION_HASH], 'seed session loaded');

  delete store.state.sessions[SESSION_HASH];
  await store.save();
  assert.equal(fake.tables.hush_account_sessions.size, 0, 'deleted session removed from Supabase');
  assert.equal(fake.tables.hush_account_profiles.size, 1, 'profile untouched');
});

test('v15.23 SupabaseAccountStore: clients without delete() still save (fake-safe)', async () => {
  const fake = seededFake({ withDelete: false });
  const store = new SupabaseAccountStore({ client: fake, log: { warn() {} }, state: emptyAccountState() });
  await store.init();
  delete store.state.sessions[SESSION_HASH];
  await store.save(); // must not throw
  assert.equal(fake.tables.hush_account_profiles.size, 1, 'upserts still landed');
});

/* ---------------- local store quarantine, persist resilience, prune ---------------- */

test('v15.23 LocalHushStoreStore: corrupt file is quarantined before the seed overwrite', async (t) => {
  const dir = await tmpDir('hush-1523-store-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  await writeFile(path.join(dir, 'hush-store.json'), '{oops', 'utf8');

  const store = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await store.init();
  const quarantined = (await readdir(dir)).filter((n) => n.startsWith('hush-store.json.corrupt-'));
  assert.equal(quarantined.length, 1);
  assert.equal(await readFile(path.join(dir, quarantined[0]), 'utf8'), '{oops');
  assert.ok(store.catalog().length > 0, 'seed catalog still served');
});

test('v15.23 LocalHushStoreStore: a failed write does not poison the save queue', async (t) => {
  const dir = await tmpDir('hush-1523-storepersist-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const dataDir = path.join(dir, 'data');
  const store = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  await store.init();

  // Break persistence: replace the data dir with a regular file.
  await rename(dataDir, `${dataDir}-bak`);
  await writeFile(dataDir, 'blocker', 'utf8');
  const wallet = await store.claimAdReward('dev-persist');
  assert.ok(wallet.balance >= 1, 'mutation applies in memory despite the failed write');

  // Restore and prove the next save lands (queue not poisoned).
  await rm(dataDir, { force: true });
  await rename(`${dataDir}-bak`, dataDir);
  store.state.wallets['dev-persist'].adDay = '';
  store.state.wallets['dev-persist'].adCount = 0;
  await store.claimAdReward('dev-persist');
  const saved = JSON.parse(await readFile(path.join(dataDir, 'hush-store.json'), 'utf8'));
  assert.ok(saved.wallets['dev-persist'].balance >= 2, 'later writes persist again');
});

test('v15.23 coin-event prune keeps recent purchase/refund/badge-sell events', async (t) => {
  const dir = await tmpDir('hush-1523-prune-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const store = new LocalHushStoreStore({ dataDir: path.join(dir, 'data'), log: { warn() {} } });
  await store.init();

  const now = Date.now();
  const events = [{ deviceId: 'dev-prune-1', delta: -4, reason: 'purchase', refId: 'badge-star', balanceAfter: 6, at: now }];
  for (let i = 0; i < 4000; i += 1) {
    events.push({ deviceId: 'dev-prune-1', delta: 1, reason: 'ad', refId: '', balanceAfter: 1, at: 0 });
  }
  store.state.coinEvents = events;
  await store.claimAdReward('dev-prune-1'); // pushes past 4000 → prune runs

  assert.ok(
    store.state.coinEvents.some((e) => e.reason === 'purchase' && e.refId === 'badge-star'),
    'recent purchase event retained for refund verification'
  );
  assert.ok(store.state.coinEvents.length < 4001, 'old non-money events pruned');
});

/* ---------------- steam cache eviction ---------------- */

test('v15.23 steam cache: expired entries evicted, cache hard-capped', async () => {
  const cache = new Map();
  const now = 1_000_000_000;
  cache.set('730', { at: now - 120_000, count: 42 }); // expired (ttl 60s)
  for (let i = 0; i < 1005; i += 1) cache.set(`app${i}`, { at: now - 120_000, count: 1 });

  const fetchFn = async () => ({ ok: true, json: async () => ({ response: { player_count: 99 } }) });
  const res = await fetchSteamPlayerCounts(['730'], { apiKey: 'k', fetchFn, cache, now, ttlMs: 60_000 });
  assert.equal(res.players['730'], 99, 'expired entry refetched');
  assert.ok(cache.size <= 1000, `cache capped (size ${cache.size})`);
  assert.equal(cache.has('app0'), false, 'expired entries swept');
});

/* ---------------- HTTP surface: no fingerprinting leaks ---------------- */

test('v15.23 HTTP: /api/version has no node field; /api/health hides the audit file path', async (t) => {
  const dir = await tmpDir('hush-1523-http-');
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

  const version = await (await fetch(`${url}/api/version`)).json();
  assert.equal(version.version, '15.24.0');
  assert.equal('node' in version, false, 'no node fingerprint');

  const health = await (await fetch(`${url}/api/health`)).json();
  assert.equal('filePath' in (health.audit || {}), false, 'no audit file path leak');

  // Changelog still served (mtime cache path).
  const changelogRes = await fetch(`${url}/api/changelog`);
  assert.equal(changelogRes.status, 200);
  const changelog = await changelogRes.json();
  assert.equal(changelog.version, '15.24.0');
});

/* ---------------- client units ---------------- */

test('v15.23 safeMediaUrl allowlists same-origin paths and https only', () => {
  assert.equal(safeMediaUrl('/uploads/ABCD1234/clip.mp4'), '/uploads/ABCD1234/clip.mp4');
  assert.equal(safeMediaUrl('https://cdn.example.com/clip.mp4'), 'https://cdn.example.com/clip.mp4');
  assert.equal(safeMediaUrl('http://cdn.example.com/clip.mp4'), '');
  assert.equal(safeMediaUrl('javascript:alert(1)'), '');
  assert.equal(safeMediaUrl('data:video/mp4;base64,AAAA'), '');
  assert.equal(safeMediaUrl('//evil.example.com/clip.mp4'), '');
  assert.equal(safeMediaUrl('blob:https://hush.example/1234'), '');
  assert.equal(safeMediaUrl(''), '');
  assert.equal(safeMediaUrl(undefined), '');
});

test('v15.23 room passwords: word-word-NN-word shape from a CSPRNG', async () => {
  for (let i = 0; i < 40; i += 1) {
    const pwd = generateRoomPassword();
    assert.match(pwd, /^[a-z]+-[a-z]+-\d{2}-[a-z]+$/, `shape: ${pwd}`);
    const digits = Number(pwd.split('-')[2]);
    assert.ok(digits >= 10 && digits <= 99, 'two-digit block in range');
    assert.ok(isValidRoomPassword(pwd));
  }
  const src = await read('public/js/dice-password.js');
  assert.match(src, /crypto\.getRandomValues/, 'CSPRNG used');
  assert.doesNotMatch(src, /Math\.random\(\) \* list\.length/, 'no Math.random word picking');
});

test('v15.23 game-art: unknown names and failed player fetches are negative-cached', async () => {
  let searches = 0;
  const fetchFn = async () => { searches += 1; return { ok: true, json: async () => ({ items: [] }) }; };
  assert.equal(await lookupSteamAppId('Definitely Not A Real Game XYZ', { fetchFn }), '');
  assert.equal(await lookupSteamAppId('Definitely Not A Real Game XYZ', { fetchFn }), '');
  assert.equal(searches, 1, 'second lookup served from the miss cache');

  let fetches = 0;
  const failing = async () => { fetches += 1; return { ok: false, status: 500, json: async () => ({}) }; };
  const now = Date.now();
  await fetchPlayerCount('730', { fetchFn: failing, now });
  await fetchPlayerCount('730', { fetchFn: failing, now: now + 1000 });
  assert.equal(fetches, 1, 'failed player-count fetch negative-cached');
});

/* ---------------- client wiring (source-level guards) ---------------- */

test('v15.23 wiring: network timeouts, href scheme guard, icon URL helper', async () => {
  const email = await read('src/email.js');
  assert.match(email, /AbortSignal\.timeout\(10_000\)/, 'Resend fetch is time-bounded');

  const accounts = await read('src/accounts.js');
  assert.equal((accounts.match(/AbortSignal\.timeout\(10_000\)/g) || []).length, 2, 'both Supabase Auth calls time-bounded');

  const admin = await read('public/js/admin.js');
  assert.match(admin, /parsed\.protocol === 'https:'/, 'admin site links are scheme-checked');

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /serverSettingsPreview\.src = serverIconUrl\(server\)/, 'settings preview uses the sanitized icon URL helper');
});

test('v15.23 wiring: e2ee peer cap re-checked after async ICE, gif generation token, single-flight guards', async () => {
  const e2ee = await read('public/js/e2ee-channel.js');
  assert.equal((e2ee.match(/getIceServers\(\)[\s\S]{0,120}this\._evictIfFull\(\);/g) || []).length, 2, 'cap re-checked after ICE fetch in startOffer + handleOffer');

  const gif = await read('public/js/gif-panel.js');
  // v15.24: the per-container generation helper replaced the loader-local
  // loadSeq counter so renderMine shares the same invalidation.
  assert.match(gif, /nextContainerGeneration/, 'gif loads carry a generation token');
  assert.match(gif, /isCurrentContainerGeneration\(results, seq\)/, 'stale gif responses dropped');

  const mobile = await read('public/js/mobile.js');
  assert.match(mobile, /wakeLockRequest/, 'wake lock acquisition is single-flight');

  const activity = await read('public/js/activity.js');
  assert.match(activity, /pollInFlight/, 'game-detection poll is single-flight');
});

test('v15.23 wiring: preview blob URLs revoked, personal-sound blobs revoked, mic-close labelled', async () => {
  const landing = await read('public/js/landing.js');
  assert.match(landing, /revokeObjectURL\(serverImagePreview\.src\)/, 'landing preview revokes previous URL');

  for (const rel of ['public/js/server.js', 'public/js/room.js']) {
    const src = await read(rel);
    assert.match(src, /revokeObjectURL\(els\.profilePicturePreview\.src\)/, `${rel} preview revokes previous URL`);
  }

  const store = await read('public/js/soundboard-store.js');
  assert.match(store, /deletePersonalSound[\s\S]{0,400}revokeObjectURL/, 'personal sound delete revokes its blob URL');

  const roomHtml = await read('public/room.html');
  assert.match(roomHtml, /id="mic-close"[^>]*aria-label="Close"/, 'mic-close button is labelled');
});

test('v15.23 i18n: server.e2eeBadge exists, soundboard.delete un-duplicated', async () => {
  const ui = await read('public/js/i18n/ui.js');
  assert.match(ui, /'server\.e2eeBadge':/, 'e2ee badge label translated');
  assert.equal((ui.match(/'soundboard\.delete':/g) || []).length, 1, 'built-in sound name key appears once');
  assert.equal((ui.match(/'soundboard\.deleteCustom':/g) || []).length, 1, 'custom-delete key exists once');

  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /t\('soundboard\.deleteCustom'\)/, 'room.js uses the dedicated key');
});

test('v15.23 soundboard: every legacy id maps to a real built-in sound', async () => {
  const src = await read('public/js/soundboard.js');
  const ids = new Set([...src.matchAll(/\{ id: '([a-z_]+)'/g)].map((m) => m[1]));
  const legacy = src.match(/LEGACY_BOARD_MAP = \{([\s\S]*?)\};/)[1];
  const targets = [...legacy.matchAll(/: '([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(targets.length >= 10, 'legacy map parsed');
  for (const target of targets) assert.ok(ids.has(target), `legacy target '${target}' is a real sound id`);
});

test('v15.23 css: no NUL bytes in room.css', async () => {
  const bytes = await readFile(path.join(ROOT, 'public/css/room.css'));
  assert.equal(bytes.includes(0), false);
});

/* ---------------- version pins ---------------- */

test('v15.23 version pins: 15.24.0 everywhere, shell v26, libraries log untouched', async () => {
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
