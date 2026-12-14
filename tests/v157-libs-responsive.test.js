import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

/* ---------------- Libraries updated to latest ---------------- */

test('v15.7 root libraries are on their latest releases', async () => {
  const pkg = await readJson('package.json');
  assert.match(pkg.dependencies.dotenv, /^\^18\./, 'dotenv 18 (two majors up)');
  assert.match(pkg.dependencies['@supabase/server'], /^\^1\.10\./, '@supabase/server 1.10');
  assert.match(pkg.dependencies['@supabase/supabase-js'], /^\^2\.120\./, '@supabase/supabase-js 2.120 (required peer, stays declared)');
  assert.equal(pkg.dependencies['mediasoup-client'], undefined, 'mediasoup-client is build-time only now');
  assert.match(pkg.devDependencies['mediasoup-client'], /^\^3\./, 'mediasoup-client declared in devDependencies for the bundle build');

  const lock = await readJson('package-lock.json');
  assert.equal(lock.packages['node_modules/dotenv'].version, '18.0.10');
  assert.equal(lock.packages['node_modules/@supabase/server'].version, '1.10.0');
  assert.equal(lock.packages['node_modules/@supabase/supabase-js'].version, '2.120.0');
});

test('v15.7 dotenv 18 runs quiet and desktop CLI is current', async () => {
  const server = await read('server.js');
  assert.match(server, /dotenv\.config\(\{ path: path\.join\(ROOT, file\), quiet: true \}\)/, 'dotenv 17+ injection log silenced');
  const desktopPkg = await readJson('desktop/package.json');
  assert.match(desktopPkg.devDependencies['@tauri-apps/cli'], /^\^2\.13\.1$/, 'Tauri CLI 2.13.1');
});

/* ---------------- Libraries log fixes ---------------- */

test('v15.7 libraries log labels every library correctly and has a deps tab', async () => {
  const js = await read('public/js/libraries-log.js');
  assert.match(js, /lib === 'deps'/, 'deps gets its own label');
  assert.match(js, /lib === 'mic'/, 'mic keeps its explicit branch');
  assert.match(js, /return String\(lib \|\| 'mic'\)/, 'unknown libraries show their own id instead of mic');
  assert.match(js, /\{ id: 'deps', label:/, 'Dependencies filter tab exists');

  const data = await readJson('public/libraries-changelog.json');
  assert.equal(data.version, 'libraries-3.15.0');
  // v15.15.0 inserted admin 1.0.0 + responsive 1.3.0 over v15.14.1's
  // responsive 1.2.1 (over v15.14's accounts 1.1.0, v15.13's responsive
  // 1.2.0, and v15.12.1's accounts 1.0.1 over accounts 1.0.0), so deps now
  // sits at index 11 (below admin 1.0.0, responsive 1.3.0/1.2.1, accounts
  // 1.1.0, responsive 1.2.0, accounts 1.0.1/1.0.0, responsive 1.1.0,
  // designer 1.1.0/1.0.0 and the v15.8 store entry).
  assert.equal(data.entries[11].library, 'deps', 'deps update sits below the newer accounts/responsive/store/designer entries');
  assert.ok(
    data.entries[0].ts > data.entries[1].ts
      && data.entries[1].ts > data.entries[2].ts
      && data.entries[2].ts > data.entries[3].ts
      && data.entries[3].ts > data.entries[4].ts
      && data.entries[4].ts > data.entries[5].ts
      && data.entries[5].ts > data.entries[6].ts
      && data.entries[6].ts > data.entries[7].ts
      && data.entries[7].ts > data.entries[8].ts,
    'entries remain newest-first'
  );
  assert.match(data.entries[11].pointsEn.join(' '), /dotenv 16\.6\.1 to 18\.0\.10/, 'entry documents the dotenv major jump');
});

/* ---------------- Responsive deep fixes ---------------- */

test('v15.7 mic slider rows stack on small phones', async () => {
  const roomCss = await read('public/css/room.css');
  assert.match(roomCss, /@media \(max-width: 480px\) \{\s*\.mic-slider-row \{ grid-template-columns: minmax\(0, 1fr\) 52px; \}/, 'label column no longer starves the slider');
  assert.match(roomCss, /\.mic-slider-row > label \{ grid-column: 1 \/ -1; \}/, 'label spans its own row');
});

test('v15.7 touch targets at 44px on server and nav', async () => {
  const serverCss = await read('public/css/server.css');
  assert.match(serverCss, /\.server-channel-del \{ min-width: 44px; min-height: 44px;/, 'channel delete is a full touch target');
  assert.doesNotMatch(serverCss, /\.server-channel-del \{ min-width: 36px/, 'old 36px target gone');
  const mobileCss = await read('public/css/mobile.css');
  assert.match(mobileCss, /v15\.7 responsive deep-fix layer/, 'layer present');
  assert.match(mobileCss, /\.nav-utility \.btn-sm,\s*\.nav-utility \.nav-support,/, 'nav buttons covered');
  assert.match(mobileCss, /@media \(max-width: 380px\) \{\s*\.stage \{ min-height: min\(460px, 78dvh\); \}/, 'stage sized for tiny phones');
});

test('v15.7 print stylesheet prints the transcript, not the chrome', async () => {
  const mobileCss = await read('public/css/mobile.css');
  assert.match(mobileCss, /@media print \{/, 'print rules exist');
  assert.match(mobileCss, /\.control-bar, \.composer, \.chat-fab, \.stage,/, 'app chrome hidden in print');
  assert.match(mobileCss, /\.messages \{ overflow: visible !important; max-height: none !important; \}/, 'transcript fully visible');
});

test('v15.7 404 viewport matches the other pages', async () => {
  const html = await read('public/404.html');
  assert.match(html, /viewport-fit=cover, interactive-widget=resizes-content/, 'keyboard-aware viewport everywhere');
});

/* ---------------- Version ---------------- */

test('v15.7 version is 15.15.0 in package, constants, changelog and desktop config', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.15.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.15\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.15.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.15\.0:/, 'newest entry on top');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.ok(changelog.entries.some((e) => /^v15\.7:/.test(e.titleEn)), 'v15.7 entry retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.15\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.15.0');
});
