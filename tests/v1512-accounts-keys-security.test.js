import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';
import {
  createAccountService,
  hashPassword,
  verifyPassword,
  cleanAccountEmail
} from '../src/accounts.js';
import { RoomKeyManager } from '../src/room-keys.js';
import { roomAdmission, mediaPolicy } from '../src/room-policy.js';
import { AnonymizedMetrics, sanitizeMetricFields } from '../src/metrics.js';
import { buildIceServers, describeTurn, createTurnCredential } from '../src/ice.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const FP_C = 'c'.repeat(64);
const PUB = 'A'.repeat(88);

/* ---------------- Password hashing (unit) ---------------- */

test('v15.12 passwords are scrypt-hashed and verified constant-shape', async () => {
  const stored = await hashPassword('correct horse battery');
  assert.match(stored, /^scrypt:16384:/);
  assert.ok(!stored.includes('correct horse'));
  assert.equal(await verifyPassword('correct horse battery', stored), true);
  assert.equal(await verifyPassword('wrong password', stored), false);
  assert.equal(await verifyPassword('correct horse battery', 'garbage'), false);
  assert.equal(cleanAccountEmail('  User@Example.COM '), 'user@example.com');
  assert.equal(cleanAccountEmail('not-an-email'), '');
});

/* ---------------- Metrics privacy (unit) ---------------- */

test('v15.12 metrics drop every content/identity field', () => {
  const clean = sanitizeMetricFields({
    code: 'Ok_Login',
    backend: 'Supabase',
    count: 3,
    durationMs: 42,
    email: 'victim@example.com',
    password: 'hunter2-hunter2',
    message: 'secret meeting at dawn',
    token: 'raw-bearer-token',
    wrappedKey: 'v1.abc.def',
    ip: '203.0.113.7',
    deviceId: 'dev-12345678'
  });
  assert.deepEqual(clean, { code: 'ok_login', backend: 'supabase', count: 3, durationMs: 42 });

  const metrics = new AnonymizedMetrics();
  metrics.record('account.login', { code: 'invalid-credentials', email: 'x@y.z', password: 'p' });
  metrics.recordError('secret meeting text');
  const snapshot = JSON.stringify(metrics.snapshot());
  assert.ok(!snapshot.includes('x@y.z'));
  assert.ok(!snapshot.includes('secret meeting'));
  assert.equal(metrics.snapshot().events['account.login'], 1);
});

/* ---------------- Room policy (unit) ---------------- */

test('v15.12 smart room admission: publishers, then spectators, then full', () => {
  assert.deepEqual(
    (({ ok, role, canPublish }) => ({ ok, role, canPublish }))(roomAdmission(0)),
    { ok: true, role: 'publisher', canPublish: true }
  );
  assert.equal(roomAdmission(11).role, 'publisher');
  assert.equal(roomAdmission(12).role, 'spectator');
  assert.equal(roomAdmission(47).ok, true);
  assert.equal(roomAdmission(48).ok, false);
  assert.equal(roomAdmission(48).error, 'room-full');
  // A small injected publisher budget (tests/other embedders) is honored.
  assert.equal(roomAdmission(2, { publisherLimit: 2 }).role, 'spectator');
  assert.ok(mediaPolicy(4).maxScreenPublishers >= mediaPolicy(20).maxScreenPublishers);
  assert.ok(mediaPolicy(20).maxVideoPublishers < mediaPolicy(4).maxVideoPublishers, 'video budget shrinks when crowded');
});

/* ---------------- Room-key epochs (unit) ---------------- */

test('v15.12 room-key epochs: rotation destroys old wrapped keys', () => {
  const manager = new RoomKeyManager();
  const scope = 'server:srv1';
  manager.addMember(scope, FP_A);
  manager.putWrapped(scope, { epoch: 1, forFingerprint: FP_B, wrappedKey: 'v1.ivHere.ctHere123456', fromFingerprint: FP_A });
  assert.ok(manager.getWrapped(scope, FP_B));

  const rotated = manager.rotate(scope, { memberFingerprint: FP_B });
  assert.equal(rotated.epoch, 2);
  assert.equal(manager.getWrapped(scope, FP_B), null, 'old-epoch blob destroyed');
  assert.ok(!rotated.members.includes(FP_B), 'departed member removed');

  assert.throws(
    () => manager.putWrapped(scope, { epoch: 1, forFingerprint: FP_C, wrappedKey: 'v1.ivHere.ctHere123456' }),
    /current epoch/
  );
  manager.putWrapped(scope, { epoch: 2, forFingerprint: FP_C, wrappedKey: 'v1.ivHere.ctHere123456' });
  assert.ok(manager.getWrapped(scope, FP_C, 2));
  assert.equal(manager.getWrapped(scope, FP_C, 1), null, 'stale epoch never serves');

  manager.clearForFingerprints([FP_C]);
  assert.equal(manager.getWrapped(scope, FP_C), null);
});

/* ---------------- TURN credentials (unit) ---------------- */

test('v15.12 TURN credentials expire and never contain the secret', () => {
  const secret = 'test-turn-secret-do-not-leak';
  const now = 1_800_000_000_000;
  const cred = createTurnCredential({ secret, ttlSeconds: 600, label: 'hush', now });
  assert.equal(cred.username, `${Math.floor(now / 1000) + 600}:hush`);
  assert.ok(!cred.username.includes(secret) && !cred.credential.includes(secret));

  const env = { TURN_URLS: 'turn:turn.example.com:3478', TURN_SECRET: secret, TURN_TTL_SECONDS: '600' };
  assert.equal(describeTurn(env).backend, 'selfhosted');
  const servers = buildIceServers(env, now, 'user@example.com');
  const turn = servers.find((s) => s.username);
  assert.ok(turn, 'TURN server issued');
  assert.ok(!JSON.stringify(servers).includes(secret), 'secret absent from issued config');
  assert.ok(!turn.username.includes('@'), 'email-shaped label sanitized out');

  assert.equal(describeTurn({ TURN_DISABLED: '1' }).backend, 'disabled');
  assert.equal(describeTurn({}).backend, 'open-relay');
});

/* ---------------- HTTP: accounts end to end ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1512-http-'));
  const dataDir = path.join(dir, 'data');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const metrics = new AnonymizedMetrics();
  const accountService = createAccountService({ dataDir: path.join(dir, 'accounts'), env: {}, log: { warn() {} }, metrics });
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    uploadsDir: path.join(dir, 'uploads'),
    hushStore,
    accountService,
    metrics
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${address.port}`, hush };
}

const postJson = async (url, body, headers = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
const authHeaders = (token, deviceId) => ({
  Authorization: `Bearer ${token}`,
  ...(deviceId ? { 'X-Hush-Device': deviceId } : {})
});

test('v15.12 HTTP accounts: register, wrong password, devices, revoke kills session instantly', async (t) => {
  const { url } = await makeServer(t);
  const password = 'sup3r-secret-password';

  const registered = await postJson(`${url}/api/accounts/register`, {
    email: 'Tester@Example.com',
    password,
    deviceId: 'device-alpha-001',
    fingerprint: FP_A,
    publicKey: PUB,
    deviceLabel: 'Alpha laptop'
  });
  assert.equal(registered.status, 201);
  const raw = JSON.stringify(registered.data);
  assert.ok(!raw.includes(password), 'password never echoed');
  assert.ok(!raw.includes('passwordHash'), 'hash never echoed');
  assert.ok(!raw.includes('scrypt:'), 'hash material never echoed');
  const token1 = registered.data.token;
  assert.ok(token1 && token1.length >= 32);
  assert.equal(registered.data.account.email, 'tester@example.com');
  assert.equal(registered.data.account.keyEpoch, 1);

  // Duplicate registration is a conflict, wrong password a 401.
  const dup = await postJson(`${url}/api/accounts/register`, { email: 'tester@example.com', password, deviceId: 'device-alpha-001' });
  assert.equal(dup.status, 409);
  const wrong = await postJson(`${url}/api/accounts/login`, { email: 'tester@example.com', password: 'nope-nope-nope', deviceId: 'device-alpha-001' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'invalid-credentials');

  // Second device signs in; its session works until revoked.
  const login2 = await postJson(`${url}/api/accounts/login`, {
    email: 'tester@example.com',
    password,
    deviceId: 'device-beta-0002',
    fingerprint: FP_B,
    publicKey: PUB,
    deviceLabel: 'Beta phone'
  });
  assert.equal(login2.status, 200);
  const token2 = login2.data.token;
  const me2 = await fetch(`${url}/api/accounts/me`, { headers: authHeaders(token2, 'device-beta-0002') });
  assert.equal(me2.status, 200);

  const devicesRes = await fetch(`${url}/api/accounts/devices`, { headers: authHeaders(token1, 'device-alpha-001') });
  assert.equal(devicesRes.status, 200);
  const devices = (await devicesRes.json()).devices;
  assert.equal(devices.length, 2);
  assert.ok(!JSON.stringify(devices).includes(password));

  const revoke = await fetch(`${url}/api/accounts/devices/device-beta-0002`, {
    method: 'DELETE',
    headers: authHeaders(token1, 'device-alpha-001')
  });
  assert.equal(revoke.status, 200);
  const me2After = await fetch(`${url}/api/accounts/me`, { headers: authHeaders(token2, 'device-beta-0002') });
  assert.equal(me2After.status, 401, 'revoked device session dies immediately');
  const me1After = await fetch(`${url}/api/accounts/me`, { headers: authHeaders(token1, 'device-alpha-001') });
  assert.equal(me1After.status, 200, 'revoking device keeps its own session');

  // Cannot revoke a device that is not yours.
  const foreign = await fetch(`${url}/api/accounts/devices/device-gamma-003`, {
    method: 'DELETE',
    headers: authHeaders(token1, 'device-alpha-001')
  });
  assert.equal(foreign.status, 404);
});

test('v15.12 HTTP rotation: key epoch bumps and other sessions die', async (t) => {
  const { url } = await makeServer(t);
  const password = 'sup3r-secret-password';
  const reg = await postJson(`${url}/api/accounts/register`, {
    email: 'rotate@example.com', password, deviceId: 'device-alpha-001', fingerprint: FP_A, publicKey: PUB
  });
  const token1 = reg.data.token;
  const login2 = await postJson(`${url}/api/accounts/login`, {
    email: 'rotate@example.com', password, deviceId: 'device-beta-0002', fingerprint: FP_B, publicKey: PUB
  });
  const token2 = login2.data.token;

  const rotated = await postJson(`${url}/api/accounts/rotate-keys`, { revokeOtherDevices: true }, authHeaders(token1, 'device-alpha-001'));
  assert.equal(rotated.status, 200);
  assert.equal(rotated.data.keyEpoch, 2);

  const me2 = await fetch(`${url}/api/accounts/me`, { headers: authHeaders(token2, 'device-beta-0002') });
  assert.equal(me2.status, 401, 'other-device session revoked by rotation');
  const me1 = await fetch(`${url}/api/accounts/me`, { headers: authHeaders(token1, 'device-alpha-001') });
  assert.equal(me1.status, 200);
  assert.equal((await me1.json()).account.keyEpoch, 2);
});

test('v15.12 HTTP guest device keys + room-key wrapped flow over the API', async (t) => {
  const { url } = await makeServer(t);

  const guest = await postJson(`${url}/api/device-keys`, {
    deviceId: 'guest-device-01', fingerprint: FP_A, publicKey: PUB, label: 'Guest phone'
  });
  assert.equal(guest.status, 201);
  const fetched = await fetch(`${url}/api/device-keys/${FP_A}`);
  assert.equal(fetched.status, 200);
  assert.equal((await fetched.json()).deviceKey.publicKey, PUB);

  const scope = encodeURIComponent('server:srv-9');
  const scopeRes = await fetch(`${url}/api/room-keys/${scope}`);
  assert.equal(scopeRes.status, 200);
  const { epoch } = await scopeRes.json();
  assert.equal(epoch, 1);

  const put = await postJson(`${url}/api/room-keys/${scope}/wrapped`, {
    epoch, forFingerprint: FP_B, wrappedKey: 'v1.aXY0aXY.biB0aGlzIGlzIGEgd3JhcHBlZA', fromFingerprint: FP_A
  });
  assert.equal(put.status, 201);

  const got = await fetch(`${url}/api/room-keys/${scope}/wrapped/${FP_B}`);
  assert.equal(got.status, 200);
  assert.match((await got.json()).wrappedKey, /^v1\./);

  // Stale epoch writes are rejected with 409 and the current epoch.
  const stale = await postJson(`${url}/api/room-keys/${scope}/wrapped`, {
    epoch: 99, forFingerprint: FP_C, wrappedKey: 'v1.aXY0aXY.biB0aGlzIGlzIGEgd3JhcHBlZA'
  });
  assert.equal(stale.status, 409);

  // Member-left rotation destroys the blob.
  const rotated = await postJson(`${url}/api/room-keys/${scope}/rotate`, { reason: 'member-left', memberFingerprint: FP_B });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.data.epoch, 2);
  const gone = await fetch(`${url}/api/room-keys/${scope}/wrapped/${FP_B}`);
  assert.equal(gone.status, 404);
});

test('v15.12 HTTP metrics endpoint exposes counters only — no content, no identity', async (t) => {
  const { url } = await makeServer(t);
  await postJson(`${url}/api/accounts/login`, { email: 'ghost@example.com', password: 'whatever-123', deviceId: 'device-alpha-001' });
  await fetch(`${url}/api/ice`);

  const res = await fetch(`${url}/api/health/metrics`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(!body.includes('ghost@example.com'), 'no emails in metrics');
  assert.ok(!body.includes('whatever-123'), 'no passwords in metrics');
  const data = JSON.parse(body);
  assert.equal(data.metrics.events['account.login'], 1);
  assert.ok((data.metrics.errors['invalid-credentials'] || 0) >= 1, 'failure code counted');
  assert.ok(typeof data.turn.backend === 'string');
});

/* ---------------- Wiring: download menu, updater, coturn, clients ---------------- */

test('v15.12 landing has ONE download toggle whose panel holds desktop + PWA', async () => {
  const html = await read('public/index.html');
  assert.equal((html.match(/data-app-download-btn/g) || []).length, 1, 'exactly one download toggle');
  assert.match(html, /data-app-download-panel/, 'panel present');
  const panelAt = html.indexOf('data-app-download-panel');
  const desktopAt = html.indexOf('data-desktop-download');
  const pwaAt = html.indexOf('data-pwa-install');
  assert.ok(panelAt > -1 && desktopAt > panelAt && pwaAt > desktopAt, 'both choices live inside the panel, desktop first');
  assert.match(html, /<span class="nav-action-label">Download app<\/span>/, 'labelled (not icon-only)');

  const menu = await read('public/js/app-download.js');
  assert.match(menu, /data-app-download-btn/);
  assert.match(menu, /aria-expanded/);
  assert.match(menu, /Escape/);
  assert.match(menu, /inDesktopApp/);

  const landing = await read('public/js/landing.js');
  assert.match(landing, /initAppDownloadMenu\(\)/);
  assert.match(landing, /initAccounts\(\)/);
});

test('v15.12 updater rebuild: legacy chain + open-url fallbacks in JS and Rust', async () => {
  const js = await read('public/js/app-update.js');
  assert.match(js, /waitForInvoke/, 'waits for a late IPC bridge');
  assert.match(js, /tryLegacyChain/, 'legacy check/download/launch chain for old shells');
  assert.match(js, /'download_update'/);
  assert.match(js, /'launch_installer'/);
  assert.match(js, /open_installer_url/, 'Rust-side browser fallback');
  assert.match(js, /friendlyError/, 'ACL strings become human sentences');
  assert.match(js, /install_update_now|install_update'/);

  const rs = await read('desktop/src-tauri/src/lib.rs');
  assert.match(rs, /async fn install_update_now/);
  assert.match(rs, /async fn download_and_install_update/);
  assert.match(rs, /fn open_installer_url/);
  assert.match(rs, /install_update_now,\s*\n\s*download_and_install_update,\s*\n\s*open_installer_url/, 'new commands registered');
  assert.match(rs, /looks incomplete/, 'truncated installers rejected');

  const cap = await readJson('desktop/src-tauri/capabilities/default.json');
  assert.ok(cap.remote.urls.includes('https://hush-u0w6.onrender.com/*'));
  assert.ok(cap.remote.urls.includes('https://hush-five-chi.vercel.app/*'));
});

test('v15.12 coturn production files use REST auth and hold no real secret', async () => {
  const conf = await read('deploy/coturn/coturn.conf');
  assert.match(conf, /use-auth-secret/);
  assert.match(conf, /static-auth-secret=CHANGE_ME_WITH_A_LONG_RANDOM_SECRET/);
  assert.match(conf, /denied-peer-ip=/);
  const compose = await read('deploy/coturn/docker-compose.yml');
  assert.match(compose, /coturn\/coturn/);
  const readme = await read('deploy/coturn/README.md');
  assert.match(readme, /TURN_SECRET/);
  assert.match(readme, /TURN_TTL_SECONDS/);
});

test('v15.12 clients ship device keys, account dialog and policy-aware joins', async () => {
  const deviceKeys = await read('public/js/device-keys.js');
  assert.match(deviceKeys, /ECDH/);
  assert.match(deviceKeys, /wrapRoomKeyForPeer/);
  assert.match(deviceKeys, /unwrapRoomKeyForMe/);
  assert.match(deviceKeys, /registerDeviceKeyWithServer/);

  const accounts = await read('public/js/accounts.js');
  assert.match(accounts, /\/api\/accounts\/register/);
  assert.match(accounts, /\/api\/accounts\/login/);
  assert.match(accounts, /My devices/);
  assert.match(accounts, /revokeDevice/);
  assert.match(accounts, /rotateMyKeys/);
  assert.ok(!accounts.includes('localStorage.setItem(TOKEN_KEY, password)'), 'passwords are never persisted');

  const realtime = await read('src/realtime.js');
  assert.match(realtime, /roomAdmission/);
  assert.match(realtime, /spectator-cannot-publish/);
  assert.match(realtime, /mediaPolicy/);

  const ice = await read('src/ice.js');
  assert.match(ice, /describeTurn/);
  assert.match(ice, /selfhosted/);

  const mobile = await read('public/css/mobile.css');
  assert.match(mobile, /v15\.12 layer/);
  assert.match(mobile, /\.app-download-panel/);
  assert.match(mobile, /\.account-dialog/);
});

/* ---------------- Supabase verifier (mocked fetch) ---------------- */

test('v15.12 Supabase mode: unconfirmed signups get no session; confirmed do', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1512-supa-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const env = { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_PUBLISHABLE_KEY: 'anon-key' };
  const mockFetch = (payload) => async () => ({
    ok: true,
    status: 200,
    json: async () => payload
  });

  const unconfirmed = createAccountService({
    dataDir: path.join(dir, 'a'), env, log: { warn() {} },
    fetchImpl: mockFetch({ user: { id: '11111111-1111-1111-1111-111111111111' } })
  });
  await unconfirmed.init();
  await assert.rejects(
    () => unconfirmed.register({ email: 'realperson@gmail.com', password: 'sup3r-secret-password', deviceId: 'device-alpha-001' }),
    (error) => error.code === 'email-not-confirmed'
  );

  const confirmed = createAccountService({
    dataDir: path.join(dir, 'b'), env, log: { warn() {} },
    fetchImpl: mockFetch({ user: { id: '22222222-2222-2222-2222-222222222222' }, access_token: 'supabase-jwt' })
  });
  await confirmed.init();
  const result = await confirmed.register({
    email: 'realperson@gmail.com', password: 'sup3r-secret-password', deviceId: 'device-alpha-001', fingerprint: FP_A, publicKey: PUB
  });
  assert.ok(result.token, 'confirmed signup receives a Hush session');
  assert.ok(!JSON.stringify(result).includes('sup3r-secret-password'));
  assert.ok(!JSON.stringify(result).includes('supabase-jwt'), 'upstream JWT is never handed to the client');

  const limited = createAccountService({
    dataDir: path.join(dir, 'c'), env, log: { warn() {} },
    fetchImpl: async () => ({ ok: false, status: 429, json: async () => ({ code: 429, error_code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' }) })
  });
  await limited.init();
  await assert.rejects(
    () => limited.register({ email: 'realperson@gmail.com', password: 'sup3r-secret-password', deviceId: 'device-alpha-001' }),
    (error) => error.code === 'auth-rate-limited'
  );
});

/* ---------------- Regression: init must never abort page wiring (15.14.0) ---------------- */

test('v15.14.0 regression: download-menu init survives a browser-shaped document (no document.dataset)', async () => {
  const source = await read('public/js/app-download.js');
  const codeOnly = source.split(/\r?\n/)
    .filter((line) => { const t = line.trim(); return !t.startsWith('//') && !t.startsWith('*'); })
    .join('\n');
  assert.ok(!/document\.dataset/.test(codeOnly), 'Document has no dataset in browsers — that throw unwired every button in 15.12.0');
  assert.match(source, /let globalBound = false/, 'once-flag is a module boolean');

  const previous = { document: globalThis.document, window: globalThis.window, localStorage: globalThis.localStorage };
  let bound = 0;
  // Browser semantics: document.dataset is undefined (dataset lives on Element).
  globalThis.document = { querySelectorAll: () => [], addEventListener: () => { bound += 1; } };
  globalThis.window = globalThis;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  try {
    const mod = await import(new URL('../public/js/app-download.js?hotfix-test=1', import.meta.url));
    mod.initAppDownloadMenu();
    mod.initAppDownloadMenu();
    assert.equal(bound, 2, 'document click+keydown listeners bound exactly once');
  } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete globalThis[key];
      else globalThis[key] = previous[key];
    }
  }

  // Optional header features are additionally guarded at the call sites,
  // so no future init throw can abort a page module again.
  const landing = await read('public/js/landing.js');
  assert.match(landing, /try \{ initAppDownloadMenu\(\); \} catch/, 'landing guards the download menu init');
  assert.match(landing, /try \{ initAccounts\(\); \} catch/, 'landing guards the accounts init');
  const room = await read('public/js/room.js');
  assert.match(room, /try \{ initAccounts\(\); \} catch/, 'room guards the accounts init');
  const server = await read('public/js/server.js');
  assert.match(server, /try \{ initAccounts\(\); \} catch/, 'server guards the accounts init');
});

/* ---------------- Version pins ---------------- */

test('v15.12 version pins roll forward to 15.15.0 everywhere', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.15.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.15\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.15.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.15\.0:/, 'newest entry on top');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries.some((e) => /^v15\.12:/.test(e.titleEn)), 'v15.12.0 entry retained below the hotfix');
  assert.ok(changelog.entries.some((e) => /^v15\.11:/.test(e.titleEn)), 'v15.11 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.15.0');
  assert.equal(libs.entries[0].library, 'admin', 'v15.15.0 admin entry on top of the libraries log');
  assert.equal(libs.entries[0].version, '1.0.0');
  assert.equal(libs.entries[1].library, 'responsive', 'v15.15.0 responsive 1.3.0 below admin');
  assert.equal(libs.entries[1].version, '1.3.0');
  assert.equal(libs.entries[2].library, 'responsive', 'v15.14.1 responsive entry retained below');
  assert.equal(libs.entries[2].version, '1.2.1');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.1.0'), 'v15.14 accounts 1.1.0 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.0'), 'v15.13 responsive entry retained below');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.0.1'), 'accounts 1.0.1 hotfix retained below');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.0.0'), 'accounts 1.0.0 retained below');
  assert.equal(libs.entries[0].pointsEn.length, libs.entries[0].pointsAr.length);
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.15\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.15.0');
});
