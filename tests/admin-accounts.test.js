import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, mkdir, writeFile, access, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';
import { hashAdminKeySync } from '../src/admin-auth.js';
import { createAccountService } from '../src/accounts.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

const TEST_KEY = 'test-admin-key-v15-16';
const TEST_HASH = hashAdminKeySync(TEST_KEY);
const DEVICE = {
  deviceId: 'device-0001-abcd',
  fingerprint: 'a'.repeat(64),
  publicKey: 'A'.repeat(64),
  deviceLabel: 'Audit laptop'
};

/* ---------------- Account service admin operations (unit) ---------------- */

async function makeAccountService(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-admin-accts-'));
  const service = createAccountService({ dataDir: path.join(dir, 'data'), log: { warn() {}, error() {} } });
  await service.init();
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { service, dir };
}

test('v15.16 admin disable is enforced at login and kills live sessions; enable restores', async (t) => {
  const { service } = await makeAccountService(t);
  const registered = await service.register({ email: 'owner@example.com', password: 'correct-horse-1', ...DEVICE });
  const accountId = registered.account.id;
  assert.ok(await service.validateSession(registered.token), 'session live before disable');

  const disabled = await service.adminSetAccountDisabled(accountId, true);
  assert.equal(disabled.account.disabled, true);
  assert.ok(disabled.revokedSessions >= 1, 'live sessions revoked on disable');
  assert.equal(await service.validateSession(registered.token), null, 'old token dead after disable');
  await assert.rejects(
    service.login({ email: 'owner@example.com', password: 'correct-horse-1', ...DEVICE }),
    (error) => error.code === 'account-disabled',
    'disabled account cannot log in even with the right password'
  );

  await service.adminSetAccountDisabled(accountId, false);
  const relogin = await service.login({ email: 'owner@example.com', password: 'correct-horse-1', ...DEVICE });
  assert.ok(relogin.token, 're-enabled account can log in again');
});

test('v15.16 admin verify, email change, password reset and session revocation', async (t) => {
  const { service } = await makeAccountService(t);
  const registered = await service.register({ email: 'first@example.com', password: 'initial-pass-1', ...DEVICE });
  const accountId = registered.account.id;

  const verified = await service.adminSetAccountVerified(accountId, true);
  assert.equal(verified.account.emailVerified, true);
  const unverified = await service.adminSetAccountVerified(accountId, false);
  assert.equal(unverified.account.emailVerified, false);

  await service.adminChangeAccountEmail(accountId, 'second@example.com');
  await assert.rejects(
    service.login({ email: 'first@example.com', password: 'initial-pass-1', ...DEVICE }),
    (error) => error.code === 'invalid-credentials',
    'old email no longer signs in'
  );
  const moved = await service.login({ email: 'second@example.com', password: 'initial-pass-1', ...DEVICE });
  assert.ok(moved.token, 'new email signs in');

  await service.adminResetAccountPassword(accountId, 'brand-new-pass-2');
  assert.equal(await service.validateSession(moved.token), null, 'password reset revokes every session');
  await assert.rejects(
    service.login({ email: 'second@example.com', password: 'initial-pass-1', ...DEVICE }),
    (error) => error.code === 'invalid-credentials',
    'old password rejected after admin reset'
  );
  const fresh = await service.login({ email: 'second@example.com', password: 'brand-new-pass-2', ...DEVICE });
  assert.ok(fresh.token, 'admin-set password signs in');

  const revoked = await service.adminRevokeAccountSessions(accountId);
  assert.ok(revoked.revokedSessions >= 1);
  assert.equal(await service.validateSession(fresh.token), null, 'revoke-sessions kills the live token');
});

test('v15.16 admin permanent delete removes account, devices, sessions and profile pictures', async (t) => {
  const { service, dir } = await makeAccountService(t);
  const uploadsDir = path.join(dir, 'uploads');
  await mkdir(path.join(uploadsDir, 'profiles'), { recursive: true });
  const picture = path.join(uploadsDir, 'profiles', `${DEVICE.deviceId}.png`);
  await writeFile(picture, 'fake-png-bytes');

  const registered = await service.register({ email: 'gone@example.com', password: 'correct-horse-1', ...DEVICE });
  const result = await service.adminDeleteAccount(registered.account.id, { uploadsDir });
  assert.equal(result.ok, true);
  assert.equal(result.removedDevices, 1);
  assert.equal((await service.adminListAccounts()).length, 0, 'account gone from the admin list');
  assert.equal((await service.adminListDevices()).length, 0, 'devices gone too');
  assert.equal(await service.validateSession(registered.token), null, 'sessions gone');
  await assert.rejects(access(picture), 'profile picture deleted with the account');
  await assert.rejects(
    service.login({ email: 'gone@example.com', password: 'correct-horse-1', ...DEVICE }),
    (error) => error.code === 'invalid-credentials',
    'deleted account cannot log in'
  );
  await assert.rejects(
    service.adminDeleteAccount(registered.account.id, { uploadsDir }),
    (error) => error.code === 'account-not-found'
  );
});

test('v15.16 admin can revoke a guest device that has no account', async (t) => {
  const { service } = await makeAccountService(t);
  await service.registerGuestDeviceKey({
    deviceId: 'guest-device-99',
    fingerprint: 'b'.repeat(64),
    publicKey: 'B'.repeat(64),
    label: 'Guest phone'
  });
  const devices = await service.adminListDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].guest, true);
  const revoked = await service.adminRevokeDeviceAny('guest-device-99');
  assert.equal(revoked.revoked, true);
  assert.equal(await service.getDeviceKey('b'.repeat(64)), null, 'revoked guest key no longer served');
});

/* ---------------- Static surface ---------------- */

test('v15.16 panel ships accounts/files/stats sections, dialogs and no markup injection', async () => {
  const html = await read('public/admin.html');
  for (const id of ['health-alerts', 'chart-accounts', 'chart-audit', 'accounts-list', 'guest-devices-list', 'accounts-sites', 'accounts-search', 'files-list', 'files-usage', 'files-sites', 'files-type', 'action-dialog']) {
    assert.ok(html.includes(`id="${id}"`), `admin.html carries #${id}`);
  }
  const js = await read('public/js/admin.js');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, 'still textContent-only');
  assert.match(js, /\/accounts\?site=/, 'accounts loader is site-aware');
  assert.match(js, /\/files\?site=/, 'files loader is site-aware');
  assert.match(js, /alertSiteDown/, 'health alerts wired');
  assert.match(js, /createElementNS/, 'SVG charts built via DOM');
});

test('v15.16 mobile.css layer: dialogs centred, timer/ping never squeeze, room bar wraps', async () => {
  const css = await read('public/css/mobile.css');
  const at = css.indexOf('v15.16');
  assert.ok(at > 0, 'v15.16 layer banner exists');
  const layer = css.slice(at);
  assert.match(layer, /\.session-timer,/, 'timer anti-squeeze rule');
  assert.match(layer, /white-space: nowrap/, 'badges never wrap digits');
  assert.match(layer, /@media \(max-width: 1100px\)/, 'room bar wrap band');
  assert.match(layer, /\.room-bar \{ flex-wrap: wrap/, 'room bar wraps instead of clipping');
  assert.match(layer, /\.password-wrap \{ direction: ltr/, 'password wrap pinned LTR');
  // The v15.15 dialog bug stays fixed: margin-inline:auto on dialog itself.
  assert.match(css, /dialog \{\s*\n\s*margin-inline: auto;/, 'dialogs keep UA centering');
});

/* ---------------- HTTP integration ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-admin16-http-'));
  const dataDir = path.join(dir, 'data');
  const uploadsDir = path.join(dir, 'uploads');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const saved = {
    HUSH_ADMIN_KEY_HASH: process.env.HUSH_ADMIN_KEY_HASH,
    HUSH_ADMIN_KEY: process.env.HUSH_ADMIN_KEY,
    HUSH_ADMIN_SITES: process.env.HUSH_ADMIN_SITES
  };
  process.env.HUSH_ADMIN_KEY_HASH = TEST_HASH;
  process.env.HUSH_ADMIN_KEY = TEST_KEY; // enables peer calls + proxying
  let hush;
  try {
    hush = await createHushServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      uploadsDir,
      hushStore,
      log: { warn() {}, error() {}, info() {}, log() {} }
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  // Restore the peer env for the request phase: the router captured
  // process.env by reference, so peer/site config must stay visible.
  process.env.HUSH_ADMIN_KEY_HASH = TEST_HASH;
  process.env.HUSH_ADMIN_KEY = TEST_KEY;
  process.env.HUSH_ADMIN_SITES = JSON.stringify([
    { id: 'self-peer', name: 'Self peer', url: 'http://127.0.0.1:1' } // replaced below once listening
  ]);
  const address = await hush.start();
  process.env.HUSH_ADMIN_SITES = JSON.stringify([
    { id: 'self-peer', name: 'Self peer', url: `http://127.0.0.1:${address.port}` }
  ]);
  t.after(async () => {
    await hush.stop().catch(() => {});
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${address.port}`, uploadsDir };
}

async function call(base, method, route, { body = null, token = '', headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (body !== null) finalHeaders['Content-Type'] = 'application/json';
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, {
    method,
    headers: finalHeaders,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function unlock(base) {
  const res = await call(base, 'POST', '/api/admin/unlock', { body: { key: TEST_KEY } });
  assert.equal(res.status, 200, `unlock works: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

test('v15.16 HTTP: account lifecycle through the panel endpoints', async (t) => {
  const { base } = await makeServer(t);
  const token = await unlock(base);

  const registered = await call(base, 'POST', '/api/accounts/register', {
    body: { email: 'panel@example.com', password: 'correct-horse-1', ...DEVICE }
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.data));
  const accountId = registered.data.account.id;

  const listed = await call(base, 'GET', '/api/admin/accounts', { token });
  assert.equal(listed.status, 200);
  assert.equal(listed.data.accounts.length, 1);
  assert.equal(listed.data.accounts[0].email, 'panel@example.com');
  assert.equal(listed.data.accounts[0].deviceCount, 1);
  assert.equal(listed.data.accounts[0].activeSessions, 1);

  const disabled = await call(base, 'POST', '/api/admin/accounts/action', {
    token,
    body: { action: 'disable', id: accountId }
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.data));
  assert.equal(disabled.data.account.disabled, true);

  const loginBlocked = await call(base, 'POST', '/api/accounts/login', {
    body: { email: 'panel@example.com', password: 'correct-horse-1', ...DEVICE }
  });
  assert.equal(loginBlocked.data.error, 'account-disabled', 'panel disable blocks public login');

  const enabled = await call(base, 'POST', '/api/admin/accounts/action', {
    token,
    body: { action: 'enable', id: accountId }
  });
  assert.equal(enabled.status, 200);
  const loginOk = await call(base, 'POST', '/api/accounts/login', {
    body: { email: 'panel@example.com', password: 'correct-horse-1', ...DEVICE }
  });
  assert.equal(loginOk.status, 200, 're-enabled account logs in again');

  const unconfirmed = await call(base, 'POST', '/api/admin/accounts/action', {
    token,
    body: { action: 'delete', id: accountId, confirmEmail: 'wrong@example.com' }
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal(unconfirmed.data.error, 'delete-confirmation-required', 'delete demands the typed email');

  const deleted = await call(base, 'POST', '/api/admin/accounts/action', {
    token,
    body: { action: 'delete', id: accountId, confirmEmail: 'panel@example.com' }
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  const after = await call(base, 'GET', '/api/admin/accounts', { token });
  assert.equal(after.data.accounts.length, 0, 'account permanently gone');
});

test('v15.16 HTTP: peer endpoints accept the admin key, reject strangers, and ?site= proxies', async (t) => {
  const { base } = await makeServer(t);
  const token = await unlock(base);
  const registered = await call(base, 'POST', '/api/accounts/register', {
    body: { email: 'peer@example.com', password: 'correct-horse-1', ...DEVICE }
  });
  assert.equal(registered.status, 201);
  const accountId = registered.data.account.id;

  const noAuth = await call(base, 'GET', '/api/admin/remote-accounts');
  assert.equal(noAuth.status, 401, 'peer list refuses anonymous callers');
  const wrongKey = await call(base, 'GET', '/api/admin/remote-accounts', {
    headers: { 'X-Hush-Admin-Key': 'not-the-key' }
  });
  assert.equal(wrongKey.status, 401, 'wrong peer key refused');
  const withKey = await call(base, 'GET', '/api/admin/remote-accounts', {
    headers: { 'X-Hush-Admin-Key': TEST_KEY }
  });
  assert.equal(withKey.status, 200, 'peer key accepted server-to-server');
  assert.equal(withKey.data.accounts.length, 1);

  const peerAction = await call(base, 'POST', '/api/admin/remote-accounts/action', {
    headers: { 'X-Hush-Admin-Key': TEST_KEY },
    body: { action: 'revoke-sessions', id: accountId }
  });
  assert.equal(peerAction.status, 200, JSON.stringify(peerAction.data));

  const proxied = await call(base, 'GET', '/api/admin/accounts?site=self-peer', { token });
  assert.equal(proxied.status, 200, `?site= proxy works: ${JSON.stringify(proxied.data)}`);
  assert.equal(proxied.data.accounts.length, 1);
  const unknownSite = await call(base, 'GET', '/api/admin/accounts?site=render', { token });
  // 'render' is a configured default site only when HUSH_ADMIN_SITES is unset;
  // here the env pins self-peer only, so render is unknown on this instance.
  assert.ok([404, 502, 503].includes(unknownSite.status), 'unconfigured/unknown site does not leak local data');
  assert.notEqual(unknownSite.data?.accounts?.length, 1);
});

test('v15.16 HTTP: files list with usage, confined delete, traversal refused, stats series', async (t) => {
  const { base, uploadsDir } = await makeServer(t);
  const token = await unlock(base);

  await mkdir(path.join(uploadsDir, 'ABC123', 'board'), { recursive: true });
  await writeFile(path.join(uploadsDir, 'ABC123', 'board', 'pic.png'), 'png-bytes-here');
  await mkdir(path.join(uploadsDir, 'server-srv1', 'chan1'), { recursive: true });
  await writeFile(path.join(uploadsDir, 'server-srv1', 'chan1', 'notes.txt'), 'hello storage');
  await mkdir(path.join(uploadsDir, 'profiles'), { recursive: true });
  await writeFile(path.join(uploadsDir, 'profiles', 'device-0001-abcd.webp'), 'webp-bytes');

  const listed = await call(base, 'GET', '/api/admin/files', { token });
  assert.equal(listed.status, 200, JSON.stringify(listed.data)?.slice(0, 300));
  const paths = listed.data.files.map((f) => f.path);
  assert.ok(paths.includes('ABC123/board/pic.png'), 'room board file listed');
  assert.ok(paths.includes('server-srv1/chan1/notes.txt'), 'server file listed');
  assert.ok(paths.includes('profiles/device-0001-abcd.webp'), 'profile picture listed');
  const roomUsage = listed.data.usage.find((u) => u.ownerType === 'room' && u.ownerId === 'ABC123');
  assert.ok(roomUsage && roomUsage.bytes > 0, 'per-owner usage aggregated');
  assert.ok(listed.data.totalBytes > 0);

  const traversal = await call(base, 'POST', '/api/admin/files/delete', {
    token,
    body: { path: '../package.json' }
  });
  assert.equal(traversal.status, 400, 'path traversal refused');

  const removed = await call(base, 'POST', '/api/admin/files/delete', {
    token,
    body: { path: 'ABC123/board/pic.png' }
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  await assert.rejects(access(path.join(uploadsDir, 'ABC123', 'board', 'pic.png')), 'file deleted from disk');

  const stats = await call(base, 'GET', '/api/admin/stats', { token });
  assert.equal(stats.status, 200);
  assert.equal(stats.data.series.length, 14, '14-day series');
  assert.ok(stats.data.totals.filesBytes > 0, 'stats carry storage totals');
});

test('v15.16 HTTP: symlink escape inside uploads is refused by confined delete', async (t) => {
  const { base, uploadsDir } = await makeServer(t);
  const token = await unlock(base);

  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'hush-admin16-outside-'));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, 'secret.txt');
  await writeFile(outsideFile, 'outside-secret');
  await mkdir(path.join(uploadsDir, 'ABC123'), { recursive: true });
  try {
    await symlink(outsideFile, path.join(uploadsDir, 'ABC123', 'escape.txt'), 'file');
  } catch {
    t.skip('symlink creation is not permitted on this host');
    return;
  }

  const escaped = await call(base, 'POST', '/api/admin/files/delete', {
    token,
    body: { path: 'ABC123/escape.txt' }
  });
  assert.equal(escaped.status, 400, `symlink escape refused: ${JSON.stringify(escaped.data)}`);
  assert.equal(escaped.data.error, 'invalid-path');
  await access(outsideFile); // the outside target is untouched
});
