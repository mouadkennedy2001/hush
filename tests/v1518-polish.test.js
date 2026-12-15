import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

/* ---------------- /api/version ---------------- */

test('v15.18 GET /api/version reports the running release', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v1518-'));
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads')
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const res = await fetch(`http://127.0.0.1:${address.port}/api/version`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.name, 'hush');
  assert.equal(body.version, '15.28.0');
  assert.equal(body.channel, 'stable');
});

/* ---------------- Libraries ---------------- */

test('v15.18 mediasoup-client is on 3.27.1 with the SFU bundle rebuilt', async () => {
  const lock = await readJson('package-lock.json');
  assert.equal(lock.packages['node_modules/mediasoup-client'].version, '3.27.1');
  const bundle = await stat(path.join(ROOT, 'public/js/vendor/mediasoup-client.js'));
  assert.ok(bundle.size > 100_000, 'SFU bundle rebuilt and substantial');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0');
  assert.equal(libs.entries[5].library, 'deps', 'deps entry documents the update (below designer/badges/steam/e2ee)');
  assert.match(libs.entries[5].titleEn, /3\.27\.1/);
  assert.equal(libs.entries[5].pointsEn.length, libs.entries[5].pointsAr.length);
  assert.ok(libs.entries[5].ts > libs.entries[6].ts, 'entries remain newest-first');
});

/* ---------------- Skeleton loading ---------------- */

test('v15.18 skeleton assets exist, respect reduced motion and are wired in', async () => {
  const css = await read('public/css/skeleton.css');
  assert.match(css, /@keyframes skel-shimmer/, 'shimmer animation defined');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, 'reduced-motion guard');
  assert.match(css, /\.skel-card/, 'store card placeholders styled');

  const js = await read('public/js/skeleton.js');
  assert.match(js, /export function showSkeletonMessages/, 'message skeleton helper');
  assert.match(js, /export function showSkeletonRows/, 'row skeleton helper');
  assert.match(js, /export function showSkeletonCards/, 'card skeleton helper');
  assert.match(js, /export function clearSkeleton/, 'clear helper');
  assert.doesNotMatch(js, /innerHTML/, 'no markup injection surface');

  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /showSkeletonMessages\(els\.messages/, 'room shows message skeletons on join');
  assert.match(roomJs, /clearSkeleton\(els\.messages\)/, 'room clears skeletons on render');

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /showSkeletonMessages\(els\.messages/, 'server shows message skeletons on join');
  assert.match(serverJs, /clearSkeleton\(els\.membersList\)/, 'server clears member skeletons');

  const storeJs = await read('public/js/store.js');
  assert.match(storeJs, /showSkeletonCards\(els\.grid, 6\)/, 'store shows card skeletons while loading');

  for (const page of ['public/room.html', 'public/server.html', 'public/store.html']) {
    assert.match(await read(page), /\/css\/skeleton\.css/, `${page} loads skeleton.css`);
  }
});

/* ---------------- Shortcuts ---------------- */

test('v15.18 modifier shortcuts work even while typing', async () => {
  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /const modifier = event\.ctrlKey \|\| event\.metaKey;/, 'room reads Ctrl/Cmd combos');
  assert.match(roomJs, /if \(key === 'k'\) \{[^}]*focusSearch\(\)/, 'Ctrl+K focuses chat search');
  assert.match(roomJs, /if \(key === '\/'\) \{[^}]*openShortcuts\(\)/, 'Ctrl+/ opens the shortcuts dialog');
  assert.match(roomJs, /key === 'm'\) \{[^}]*toggleMic\(\)/, 'Ctrl+Shift+M toggles the mic');
  assert.match(roomJs, /event\.key === '1'[^}]*switchTab\('chat'\)/, 'Alt+1 switches to chat');
  assert.match(roomJs, /event\.key === '2'[^}]*switchTab\('people'\)/, 'Alt+2 switches to people');

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /e\.ctrlKey \|\| e\.metaKey\) && e\.shiftKey/, 'server reads Ctrl+Shift combos');
  assert.match(serverJs, /key === 'm'\) \{ e\.preventDefault\(\); toggleMic\(\)/, 'server Ctrl+Shift+M toggles the mic');

  const roomHtml = await read('public/room.html');
  assert.match(roomHtml, /<kbd>Ctrl\+K<\/kbd>/, 'dialog lists Ctrl+K');
  assert.match(roomHtml, /<kbd>Alt\+1 \/ Alt\+2<\/kbd>/, 'dialog lists Alt+1/Alt+2');

  const staticAr = await read('public/js/i18n/static-ar.js');
  assert.match(staticAr, /Focus chat search \(even while typing\)/, 'new dialog rows translated');
  assert.match(staticAr, /Mic, camera, or screen \(even while typing\)/, 'new dialog rows translated');
});

/* ---------------- Web auto-update ---------------- */

test('v15.18 web update check compares /api/version with the GitHub latest release', async () => {
  const js = await read('public/js/web-update.js');
  assert.match(js, /export function compareVersions/, 'semver compare exported');
  assert.match(js, /api\.github\.com\/repos\/mouadkennedy2001\/hush\/releases\/latest/, 'checks upstream releases');
  assert.match(js, /fetchJson\('\/api\/version'\)/, 'reads the running version from this host');
  assert.match(js, /controllerchange/, 'service-worker takeover offers a reload');
  assert.match(js, /inDesktopApp\(\)/, 'desktop app skipped (native update flow owns it)');
  assert.match(js, /hush:updateDismissed:/, 'dismissal remembered per version');

  for (const page of ['public/index.html', 'public/room.html', 'public/server.html']) {
    assert.match(await read(page), /\/js\/web-update\.js/, `${page} loads web-update.js`);
  }

  const sw = await read('public/sw.js');
  assert.match(sw, /hush-shell-v31/, 'SW shell bumped');
  assert.match(sw, /\/css\/skeleton\.css/, 'skeleton css precached');
});

/* ---------------- Version pins ---------------- */

test('v15.18 version pins: 15.28.0 everywhere', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.28.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.28\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.28.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.28\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.28\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3 && changelog.entries[0].pointsAr.length >= 3);
  assert.ok(changelog.entries.some((entry) => /^v15\.17\.0:/.test(entry.titleEn)), 'v15.17.0 entry retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.28\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.28.0');
});
