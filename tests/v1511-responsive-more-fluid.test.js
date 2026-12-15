import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

/* ---------------- Fluid typography ---------------- */

test('v15.11 tokens use fluid clamp type that still honors fontsize prefs', async () => {
  const tokens = await read('public/css/tokens.css');
  assert.match(tokens, /--text-display: clamp\(/, 'display type is fluid');
  assert.match(tokens, /--text-heading: clamp\(/, 'heading type is fluid');
  assert.match(tokens, /--text-subheading: clamp\(/, 'subheading type is fluid');
  assert.match(tokens, /--text-body: 1rem;/, 'body type derives from the root preference');
  assert.match(tokens, /html\[data-fontsize="large"\] \{ font-size: 18px; \}/, 'S/M/L prefs retained');
});

/* ---------------- Smart More header ---------------- */

test('v15.11 landing header folds secondary actions behind a More button', async () => {
  const html = await read('public/index.html');
  assert.match(html, /data-nav-more-btn/, 'More button present');
  assert.match(html, /aria-expanded="false"/, 'More starts collapsed');
  assert.match(html, /aria-controls="nav-utility-panel"/, 'More controls the utility panel');
  assert.match(html, /id="nav-utility-panel"/, 'utility panel id present');
  assert.match(html, /<span class="nav-more-label">More<\/span>/, 'visible More label (translated by static-ar)');

  const skips = html.match(/data-nav-more-skip/g) || [];
  assert.ok(skips.length >= 8, `secondary actions marked to fold: ${skips.length}`);
  for (const marker of ['data-open-log', 'data-open-libraries-log', 'data-open-bug-report', 'data-open-tour']) {
    assert.ok(html.includes(`data-nav-more-skip ${marker}`) || html.includes(`${marker}`), `${marker} accounted for`);
  }
  // Essential actions stay visible: Store link and Designer button are not folded.
  assert.doesNotMatch(html, /data-nav-more-skip[^>]*href="\/store"/);
  assert.doesNotMatch(html, /data-nav-more-skip[^>]*href="\/designer"/);

  const landingJs = await read('public/js/landing.js');
  assert.match(landingJs, /from '\.\/nav-more\.js'/, 'landing wires the More menu');
  assert.match(landingJs, /initNavMore\(\)/);

  const navMore = await read('public/js/nav-more.js');
  assert.match(navMore, /is-more-open/, 'toggles the open class on the header');
  assert.match(navMore, /aria-expanded/, 'keeps aria-expanded in sync');
  assert.match(navMore, /Escape/, 'Escape closes the panel');
  assert.match(navMore, /matchMedia/, 'resets when leaving the mobile breakpoint');
});

test('v15.11 mobile layer: collapsed header, labeled open panel, touch and overflow guards', async () => {
  const mobile = await read('public/css/mobile.css');
  assert.match(mobile, /v15\.11 responsive deep layer/, 'v15.11 layer present');
  assert.match(mobile, /\.nav-more-btn \{ display: none; \}/, 'More hidden on wide screens');
  assert.match(mobile, /\.site-nav:not\(\.is-more-open\) \.nav-utility \[data-nav-more-skip\] \{ display: none !important; \}/, 'secondary actions fold');
  assert.match(mobile, /\.site-nav:not\(\.is-more-open\) \.nav-links \{ display: none; \}/, 'section links fold too');
  assert.match(mobile, /\.site-nav\.is-more-open \.nav-utility \{/, 'open panel styling present');
  assert.match(mobile, /clip-path: none/, 'sr-only labels become visible text inside the panel');
  assert.match(mobile, /@media \(pointer: coarse\)/, 'coarse-pointer targets');
  assert.match(mobile, /min-height: 44px/, '44px minimum touch targets');
  assert.match(mobile, /safe-area-inset-top/, 'sticky bars respect the notch');
  assert.match(mobile, /touch-action: manipulation/, 'no double-tap zoom delay on controls');
  assert.match(mobile, /@media \(min-width: 1800px\) \{[^}]*\.container \{ width: min\(1440px/, 'wide screens get roomier containers');
});

/* ---------------- i18n + libraries log ---------------- */

test('v15.11 More label is translated and responsive has its own libraries entry', async () => {
  const staticAr = await read('public/js/i18n/static-ar.js');
  assert.match(staticAr, /More: 'المزيد'/, 'More translates in static markup');
  assert.match(staticAr, /'More options': 'خيارات إضافية'/);

  const log = await read('public/js/libraries-log.js');
  assert.match(log, /lib === 'responsive'/, 'responsive label branch');
  assert.match(log, /\{ id: 'responsive', label:/, 'responsive filter tab');

  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.21.0');
  // v15.16 put responsive 1.4.0 on top; 1.3.0, 1.2.1, 1.2.0 and 1.1.0 stay below.
  const responsiveEntry = libs.entries.find((e) => e.library === 'responsive');
  assert.ok(responsiveEntry, 'responsive entry retained');
  assert.equal(responsiveEntry.version, '1.4.0', 'newest responsive release on top');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.3.0'), 'responsive 1.3.0 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.1'), 'responsive 1.2.1 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.0'), 'responsive 1.2.0 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.1.0'), 'responsive 1.1.0 retained below');
  assert.equal(responsiveEntry.pointsEn.length, responsiveEntry.pointsAr.length);
  assert.equal(libs.entries[3].pointsEn.length, libs.entries[3].pointsAr.length);
});

/* ---------------- HTTP: pages and module serve ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1511-http-'));
  const dataDir = path.join(dir, 'data');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    uploadsDir: path.join(dir, 'uploads'),
    hushStore
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${address.port}`;
}

test('v15.11 HTTP: landing ships the More button and nav-more.js serves', async (t) => {
  const url = await makeServer(t);
  const homeRes = await fetch(`${url}/`);
  assert.equal(homeRes.status, 200);
  const home = await homeRes.text();
  assert.match(home, /data-nav-more-btn/, 'More button in served landing page');
  assert.match(home, /data-nav-more-skip/, 'foldable actions marked in served page');

  const moduleRes = await fetch(`${url}/js/nav-more.js`);
  assert.equal(moduleRes.status, 200);
  assert.match(await moduleRes.text(), /initNavMore/, 'module serves with its initializer');

  for (const page of ['/store', '/designer', '/u/demo-device']) {
    const res = await fetch(`${url}${page}`);
    assert.equal(res.status, 200, `${page} still serves`);
  }
});

/* ---------------- Version pins ---------------- */

test('v15.11 version pins roll forward to 15.21.0 everywhere', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.21.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.21\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.21.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.21\.0:/, 'v15.14.1 entry on top');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(
    changelog.entries.some((e) => /^v15\.10:/.test(e.titleEn)),
    'v15.10 entry retained below'
  );
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.21\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.21.0');
});
