import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';
import {
  AdminAuth,
  createAdminAuth,
  hashAdminKeySync,
  parseScryptHash,
  BUILT_IN_ADMIN_KEY_HASH
} from '../src/admin-auth.js';
import { parseAdminSites, DEFAULT_ADMIN_SITES } from '../src/admin.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

const TEST_KEY = 'test-admin-key-v15-15';
const TEST_HASH = hashAdminKeySync(TEST_KEY);

/* ---------------- AdminAuth unit behaviour ---------------- */

test('v15.15 AdminAuth verifies the right key and rejects wrong ones', async () => {
  const auth = createAdminAuth({ env: { HUSH_ADMIN_KEY_HASH: TEST_HASH } });
  assert.equal(await auth.verify(TEST_KEY), true, 'correct key verifies');
  assert.equal(await auth.verify(`${TEST_KEY}x`), false, 'wrong key rejected');
  assert.equal(await auth.verify(''), false, 'empty key rejected');
  assert.equal(await auth.verify(null), false, 'null key rejected');
});

test('v15.15 AdminAuth falls back to the built-in hash with no env config', async () => {
  const auth = new AdminAuth({ env: {} });
  assert.equal(auth.storedHash, BUILT_IN_ADMIN_KEY_HASH, 'built-in hash used out of the box');
  assert.ok(parseScryptHash(BUILT_IN_ADMIN_KEY_HASH), 'built-in hash parses');
});

test('v15.15 session tokens round-trip and reject tampering/expiry', async () => {
  const auth = createAdminAuth({ env: { HUSH_ADMIN_KEY_HASH: TEST_HASH } });
  const { token, expiresAt } = auth.issueToken();
  assert.ok(expiresAt > Date.now(), 'token lives in the future');
  assert.equal(auth.verifyToken(token).ok, true, 'fresh token verifies');
  const [prefix, exp, sig] = token.split('.');
  assert.equal(prefix, 'v1');
  assert.equal(auth.verifyToken(`${prefix}.${exp}.${sig}x`).ok, false, 'tampered signature rejected');
  assert.equal(auth.verifyToken(`${prefix}.${Number(exp) + 1}.${sig}`).ok, false, 'tampered expiry rejected');
  assert.equal(auth.verifyToken('garbage').ok, false, 'malformed token rejected');
  assert.equal(auth.verifyToken('').ok, false, 'empty token rejected');

  let now = Date.now();
  const clocked = new AdminAuth({ env: { HUSH_ADMIN_KEY_HASH: TEST_HASH }, now: () => now, ttlMs: 1000 });
  const minted = clocked.issueToken();
  assert.equal(clocked.verifyToken(minted.token).ok, true, 'token valid inside its window');
  now += 2000;
  assert.equal(clocked.verifyToken(minted.token).ok, false, 'expired token rejected');
});

test('v15.15 rotating the key hash invalidates outstanding sessions', async () => {
  const first = createAdminAuth({ env: { HUSH_ADMIN_KEY_HASH: TEST_HASH } });
  const { token } = first.issueToken();
  const rotated = createAdminAuth({ env: { HUSH_ADMIN_KEY_HASH: hashAdminKeySync('rotated-key') } });
  assert.equal(rotated.verifyToken(token).ok, false, 'old token dies with the old hash');
  assert.equal(await rotated.verify(TEST_KEY), false, 'old key no longer verifies');
  assert.equal(await rotated.verify('rotated-key'), true, 'new key verifies after rotation');
});

test('v15.15 plaintext env key hashes in memory and enables peer calls', async () => {
  const auth = createAdminAuth({ env: { HUSH_ADMIN_KEY: 'env-plain-key' } });
  assert.equal(await auth.verify('env-plain-key'), true, 'env key verifies via its in-memory hash');
  assert.equal(auth.peerKeyForPeers(), 'env-plain-key', 'peer key exposed server-side only');
  assert.notEqual(auth.storedHash, 'env-plain-key', 'plaintext never stored as the hash');
  const noKey = createAdminAuth({ env: { HUSH_ADMIN_KEY_HASH: TEST_HASH } });
  assert.equal(noKey.peerKeyForPeers(), '', 'no peer key without plaintext env');
});

test('v15.15 parseAdminSites guards SSRF and falls back to production defaults', async () => {
  assert.deepEqual(parseAdminSites({}), DEFAULT_ADMIN_SITES, 'defaults target Render + Vercel');
  const custom = parseAdminSites({
    HUSH_ADMIN_SITES: JSON.stringify([
      { id: 'local', name: 'Local', url: 'http://localhost:3000/' },
      { id: 'evil', name: 'Evil', url: 'http://example.com' },
      { id: 'creds', name: 'Creds', url: 'https://user:pass@hush.example.com' },
      { id: 'ok', name: 'OK', url: 'https://hush-u0w6.onrender.com/path/' }
    ])
  });
  assert.deepEqual(custom.map((s) => s.id), ['local', 'ok'], 'http-nonlocal and credentialed URLs dropped');
  assert.equal(custom[0].url, 'http://localhost:3000', 'localhost http kept, trailing slash trimmed');
  assert.equal(custom[1].url, 'https://hush-u0w6.onrender.com/path', 'path kept, trailing slash trimmed');
  assert.deepEqual(parseAdminSites({ HUSH_ADMIN_SITES: 'not json' }), DEFAULT_ADMIN_SITES, 'bad JSON falls back');
});

/* ---------------- Static surface guarantees ---------------- */

test('v15.15 admin page is hidden, noindex, and carries no key material', async () => {
  const html = await read('public/admin.html');
  assert.match(html, /name="robots" content="noindex, nofollow"/, 'robots noindex');
  assert.match(html, /id="unlock-form"/, 'lock form present');
  assert.match(html, /id="admin-key"[^>]*type="password"/, 'password input');
  assert.doesNotMatch(html, /UEbgR/, 'owner key never in the page');
  const js = await read('public/js/admin.js');
  assert.doesNotMatch(js, /UEbgR/, 'owner key never in the client script');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, 'client renders textContent only');
  assert.match(js, /sessionStorage/, 'token kept in sessionStorage (this tab only)');
  assert.match(js, /30_000/, '30s auto-refresh');
  const librariesLog = await read('public/js/libraries-log.js');
  assert.match(librariesLog, /lib === 'admin'/, 'libraries log labels the admin library');
  assert.match(librariesLog, /\{ id: 'admin', label:/, 'admin filter tab exists');
  const announcement = await read('public/js/announcement.js');
  assert.doesNotMatch(announcement, /innerHTML|outerHTML|insertAdjacentHTML/, 'announcement bar is textContent-only');
});

test('v15.15 service worker never caches /admin and shell cache rolled', async () => {
  const sw = await read('public/sw.js');
  assert.match(sw, /hush-shell-v23/, 'shell cache bumped for v15.15 and rolled since');
  assert.match(sw, /url\.pathname === '\/admin'/, '/admin excluded from cache');
});

test('v15.15 announcement bar ships on public pages and 404 loads mobile.css', async () => {
  for (const page of ['public/index.html', 'public/room.html', 'public/server.html']) {
    const html = await read(page);
    assert.match(html, /\/js\/announcement\.js/, `${page} includes the announcement bar`);
  }
  const notFound = await read('public/404.html');
  assert.match(notFound, /\/css\/mobile\.css/, '404 page loads the responsive layer');
});

test('v15.15 mobile.css carries the whole-form-factor layer', async () => {
  const css = await read('public/css/mobile.css');
  const at = css.indexOf('v15.15 layer');
  assert.ok(at > 0, 'v15.15 layer banner exists at the end of mobile.css');
  const layer = css.slice(at);
  assert.match(layer, /\.site-announcement \{/, 'announcement bar styles');
  assert.match(layer, /\.site-announcement\.is-maintenance/, 'maintenance variant');
  assert.match(layer, /@media \(min-width: 600px\) and \(max-width: 1024px\)/, 'tablet/foldable band');
  assert.match(layer, /aspect-ratio: 1\/1/, 'squarish foldable windows');
  assert.match(layer, /max-aspect-ratio: 9\/18/, 'tall portrait phones');
  assert.match(layer, /@media \(max-height: 500px\) and \(orientation: landscape\)/, 'short landscape caps');
  assert.match(layer, /max-height: min\(94dvh/, 'dialog height cap in short landscape');
  assert.match(layer, /@media \(min-width: 2800px\)/, 'ultrawide band');
  assert.match(layer, /prefers-reduced-transparency/, 'reduced transparency support');
  assert.match(layer, /forced-colors: active/, 'forced colors support');
  assert.match(layer, /env\(safe-area-inset-bottom/, 'floating layers respect safe areas');
});

/* ---------------- HTTP integration ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-admin-http-'));
  const dataDir = path.join(dir, 'data');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const previousHash = process.env.HUSH_ADMIN_KEY_HASH;
  process.env.HUSH_ADMIN_KEY_HASH = TEST_HASH;
  let hush;
  try {
    hush = await createHushServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      uploadsDir: path.join(dir, 'uploads'),
      hushStore,
      log: { warn() {}, error() {}, info() {}, log() {} }
    });
  } finally {
    if (previousHash === undefined) delete process.env.HUSH_ADMIN_KEY_HASH;
    else process.env.HUSH_ADMIN_KEY_HASH = previousHash;
  }
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${address.port}`;
}

async function call(base, method, route, { body = null, token = '' } = {}) {
  const headers = {};
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, headers: res.headers, data };
}

async function unlock(base, key = TEST_KEY) {
  const res = await call(base, 'POST', '/api/admin/unlock', { body: { key } });
  assert.equal(res.status, 200, `unlock works: ${JSON.stringify(res.data)}`);
  assert.ok(res.data.token, 'session token minted');
  return res.data.token;
}

test('v15.15 HTTP: wrong key denied, right key unlocks a session', async (t) => {
  const base = await makeServer(t);

  const wrong = await call(base, 'POST', '/api/admin/unlock', { body: { key: 'not-the-key' } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'invalid-admin-key');

  const noAuthOverview = await call(base, 'GET', '/api/admin/overview');
  assert.equal(noAuthOverview.status, 401, 'overview requires a session');

  const token = await unlock(base);
  const session = await call(base, 'GET', '/api/admin/session', { token });
  assert.equal(session.status, 200);
  assert.ok(session.data.expiresAt > Date.now(), 'session carries a future expiry');

  const overview = await call(base, 'GET', '/api/admin/overview', { token });
  assert.equal(overview.status, 200);
  assert.equal(overview.data.ok, true);
  assert.equal(typeof overview.data.health.rooms, 'number');
  assert.equal(overview.data.settings.maintenance, false, 'maintenance off by default');
  assert.match(overview.headers.get('cache-control') || '', /no-store/, 'overview never cached');

  const page = await fetch(`${base}/admin`);
  assert.equal(page.status, 200, '/admin page serves');
  assert.match(page.headers.get('cache-control') || '', /no-store/, 'admin page no-store');
  assert.match(await page.text(), /id="unlock-form"/, 'lock screen in served page');
});

test('v15.15 HTTP: admin room close/reopen is reversible and visible publicly', async (t) => {
  const base = await makeServer(t);
  const token = await unlock(base);

  const created = await call(base, 'POST', '/api/rooms', { body: { name: 'Admin test room' } });
  assert.equal(created.status, 201);
  const code = created.data.code;
  assert.ok(code, 'room code issued');

  const before = await call(base, 'GET', `/api/rooms/${code}`);
  assert.equal(before.data.adminClosed, false, 'room starts open');

  const denied = await call(base, 'POST', `/api/admin/rooms/${code}/close`, { body: { closed: true } });
  assert.equal(denied.status, 401, 'close requires the admin session');

  const closed = await call(base, 'POST', `/api/admin/rooms/${code}/close`, { token, body: { closed: true } });
  assert.equal(closed.status, 200);
  assert.equal(closed.data.adminClosed, true);

  const during = await call(base, 'GET', `/api/rooms/${code}`);
  assert.equal(during.data.adminClosed, true, 'public room view shows adminClosed');

  const reopened = await call(base, 'POST', `/api/admin/rooms/${code}/close`, { token, body: { closed: false } });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.data.adminClosed, false, 'reopen restores access (history kept)');

  const badCode = await call(base, 'POST', '/api/admin/rooms/!!/close', { token, body: { closed: true } });
  assert.equal(badCode.status, 400, 'invalid code rejected');
});

test('v15.15 HTTP: feedback moderation runs through the admin session', async (t) => {
  const base = await makeServer(t);
  const token = await unlock(base);

  const report = await call(base, 'POST', '/api/feedback/reports', {
    body: {
      title: 'Mic crashes on join',
      details: 'Opening the mic settings closes the tab every time.',
      voterId: 'device-aaaa-1111',
      author: 'Tester'
    }
  });
  assert.equal(report.status, 201, `report created: ${JSON.stringify(report.data)}`);
  const reportId = report.data.report.id;

  const suggestion = await call(base, 'POST', '/api/feedback/suggestions', {
    body: {
      title: 'Dark mode for the board',
      details: 'Please add a dark theme option for the feedback board.',
      voterId: 'device-bbbb-2222',
      author: 'Tester'
    }
  });
  assert.equal(suggestion.status, 201, `suggestion created: ${JSON.stringify(suggestion.data)}`);
  const suggestionId = suggestion.data.suggestion.id;

  const denied = await call(base, 'POST', '/api/admin/feedback/action', { body: { action: 'fix-report', id: reportId } });
  assert.equal(denied.status, 401, 'feedback action requires the admin session');

  const fixed = await call(base, 'POST', '/api/admin/feedback/action', { token, body: { action: 'fix-report', id: reportId } });
  assert.equal(fixed.status, 200);
  assert.equal(fixed.data.report.status, 'fixed');

  const approved = await call(base, 'POST', '/api/admin/feedback/action', { token, body: { action: 'approve-suggestion', id: suggestionId } });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.suggestion.status, 'approved');

  const overview = await call(base, 'GET', '/api/admin/overview', { token });
  const listed = overview.data.feedback.reports.find((r) => r.id === reportId);
  assert.equal(listed.status, 'fixed', 'overview reflects the fix');
});

test('v15.15 HTTP: announcement + maintenance switch gates new rooms', async (t) => {
  const base = await makeServer(t);
  const token = await unlock(base);

  const initial = await call(base, 'GET', '/api/admin/announcement');
  assert.equal(initial.status, 200, 'announcement is public');
  assert.equal(initial.data.maintenance, false);

  const saved = await call(base, 'POST', '/api/admin/settings', {
    token,
    body: {
      announcementEn: 'Scheduled upgrade tonight',
      announcementAr: 'ترقية مجدولة الليلة',
      maintenance: true
    }
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.maintenance, true);

  const pub = await call(base, 'GET', '/api/admin/announcement');
  assert.equal(pub.data.maintenance, true, 'public banner sees maintenance');
  assert.equal(pub.data.announcementEn, 'Scheduled upgrade tonight');
  assert.equal(pub.data.announcementAr, 'ترقية مجدولة الليلة');

  const blocked = await call(base, 'POST', '/api/rooms', { body: { name: 'Should be blocked' } });
  assert.equal(blocked.status, 503, 'maintenance blocks new rooms');
  assert.equal(blocked.data.error, 'maintenance');

  const off = await call(base, 'POST', '/api/admin/settings', { token, body: { maintenance: false } });
  assert.equal(off.status, 200);
  const allowed = await call(base, 'POST', '/api/rooms', { body: { name: 'Back open' } });
  assert.equal(allowed.status, 201, 'rooms open again after maintenance ends');
});

test('v15.15 HTTP: admin actions land in the audit log', async (t) => {
  const base = await makeServer(t);
  const token = await unlock(base);
  await call(base, 'POST', '/api/admin/settings', { token, body: { maintenance: true } });

  const audit = await call(base, 'GET', '/api/admin/audit?limit=50', { token });
  assert.equal(audit.status, 200);
  const types = audit.data.entries.map((e) => e.type);
  assert.ok(types.includes('admin.unlock'), `unlock audited: ${types.join(',')}`);
  assert.ok(types.includes('admin.settings'), `settings audited: ${types.join(',')}`);

  const denied = await call(base, 'GET', '/api/admin/audit');
  assert.equal(denied.status, 401, 'audit requires the admin session');
});

/* ---------------- Version pins ---------------- */

test('v15.15 version pins: 15.20.0 everywhere with admin 1.0.0 + responsive 1.3.0 on top', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.20.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.20\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.20.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.20\.0:/, 'v15.16.0 entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.20\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries.some((e) => /^v15\.14\.1:/.test(e.titleEn)), 'v15.14.1 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.20.0');
  assert.equal(libs.entries[3].library, 'admin');
  assert.equal(libs.entries[3].version, '1.1.0');
  assert.equal(libs.entries[4].library, 'responsive');
  assert.equal(libs.entries[4].version, '1.4.0');
  assert.equal(libs.entries[6].library, 'responsive');
  assert.equal(libs.entries[6].version, '1.3.0', 'previous responsive release retained below');
  assert.equal(libs.entries[3].pointsEn.length, libs.entries[3].pointsAr.length);
  assert.equal(libs.entries[4].pointsEn.length, libs.entries[4].pointsAr.length);
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.20\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.20.0');
});

