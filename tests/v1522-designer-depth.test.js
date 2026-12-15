import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STORE_ANIMATIONS,
  STORE_PATTERNS,
  STORE_BORDERS,
  STORE_FONTS,
  colorRelativeLuminance,
  isNearWhiteColor,
  buildDesignerItem,
  normalizeStoreCatalogItem
} from '../src/store-catalog.js';
import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const DESIGNER = 'dev-designer-1522';

function deepFrame(overrides = {}) {
  return {
    id: 'deep-glow-frame',
    type: 'avatar-frame',
    nameEn: 'Deep glow frame',
    nameAr: 'إطار التوهج العميق',
    descriptionEn: 'A glowing wiggling frame with confetti.',
    descriptionAr: 'إطار متوهج متمايل مع قصاصات ملونة.',
    price: 'free',
    priceCoins: 0,
    payload: {
      color: '#22d3ee',
      accent: '#e879f9',
      glow: 'rgba(34, 211, 238, 0.5)',
      animation: 'glow',
      pattern: 'confetti',
      border: 'ridge',
      font: 'handwritten'
    },
    ...overrides
  };
}

function tripleName(overrides = {}) {
  return {
    id: 'triple-name',
    type: 'name-color',
    nameEn: 'Triple name',
    nameAr: 'اسم ثلاثي',
    descriptionEn: 'A three-stop name gradient.',
    descriptionAr: 'تدرج اسم ثلاثي.',
    price: 'free',
    priceCoins: 0,
    payload: {
      color: '#8b5cf6',
      color2: '#f59e0b',
      color3: '#ec4899',
      secondary: '#39c2d7',
      animation: 'shine',
      border: 'groove',
      font: 'handwritten'
    },
    ...overrides
  };
}

/* ---------------- Expanded vocabularies ---------------- */

test('v15.22 catalog vocabularies gain glow/wiggle, bubbles/confetti, ridge/groove, handwritten', () => {
  for (const token of ['glow', 'wiggle']) assert.ok(STORE_ANIMATIONS.includes(token), `animation ${token}`);
  for (const token of ['bubbles', 'confetti']) assert.ok(STORE_PATTERNS.includes(token), `pattern ${token}`);
  for (const token of ['ridge', 'groove']) assert.ok(STORE_BORDERS.includes(token), `border ${token}`);
  assert.ok(STORE_FONTS.includes('handwritten'), 'font handwritten');
  // Every earlier token stays (existing published items keep working).
  for (const token of ['pulse', 'shine', 'spin', 'float', 'bounce']) assert.ok(STORE_ANIMATIONS.includes(token));
  for (const token of ['dots', 'stripes', 'grid', 'sparkle', 'waves']) assert.ok(STORE_PATTERNS.includes(token));
  for (const token of ['solid', 'double', 'dashed', 'dotted']) assert.ok(STORE_BORDERS.includes(token));
  for (const token of ['bold', 'rounded', 'mono', 'serif']) assert.ok(STORE_FONTS.includes(token));
});

test('v15.22 buildDesignerItem accepts the new tokens and drops unknown ones', () => {
  const item = buildDesignerItem(deepFrame(), DESIGNER);
  assert.equal(item.payload.animation, 'glow');
  assert.equal(item.payload.pattern, 'confetti');
  assert.equal(item.payload.border, 'ridge');
  assert.equal(item.payload.font, 'handwritten');

  const messy = buildDesignerItem(deepFrame({
    payload: {
      ...deepFrame().payload,
      animation: 'wiggle',
      pattern: 'bubbles',
      border: 'groove',
      font: 'cursive',
      evil: 'url(javascript:alert(1))'
    }
  }), DESIGNER);
  assert.equal(messy.payload.animation, 'wiggle');
  assert.equal(messy.payload.pattern, 'bubbles');
  assert.equal(messy.payload.border, 'groove');
  assert.equal(messy.payload.font, undefined, 'unknown font dropped, not coerced');
  assert.equal(messy.payload.evil, undefined);

  const name = buildDesignerItem(tripleName(), DESIGNER);
  assert.equal(name.payload.color2, '#f59e0b');
  assert.equal(name.payload.color3, '#ec4899');
  assert.equal(name.payload.border, 'groove');
});

/* ---------------- Contrast guard ---------------- */

test('v15.22 luminance math: white is 1, black is 0, near-white threshold at 0.97', () => {
  assert.ok(Math.abs(colorRelativeLuminance('#ffffff') - 1) < 1e-9);
  assert.equal(colorRelativeLuminance('#000000'), 0);
  assert.equal(colorRelativeLuminance('not-a-color'), null);
  assert.equal(isNearWhiteColor('#ffffff'), true);
  assert.equal(isNearWhiteColor('#fefefe'), true);
  assert.equal(isNearWhiteColor('#ede9fe'), false, 'pale lavender stays visible');
  assert.equal(isNearWhiteColor('#fafafa'), false, 'light gray (luminance ~0.956) stays visible at the 0.97 threshold');
  assert.equal(isNearWhiteColor('#fdfdfd'), true, 'barely-off-white crosses the threshold');
  assert.equal(isNearWhiteColor('#8b5cf6'), false);
  assert.equal(isNearWhiteColor('#39c2d7'), false);
});

test('v15.22 contrast guard drops near-white name-color stops but keeps other types intact', () => {
  const item = buildDesignerItem(tripleName({
    payload: {
      color: '#ffffff',
      color2: '#f59e0b',
      color3: '#fdfdfd',
      secondary: '#fefefe',
      animation: 'shine'
    }
  }), DESIGNER);
  assert.equal(item.payload.color, undefined, 'white primary dropped');
  assert.equal(item.payload.color2, '#f59e0b', 'visible mid stop kept');
  assert.equal(item.payload.color3, undefined, 'near-white late stop dropped');
  assert.equal(item.payload.secondary, undefined, 'near-white glow end dropped');

  // The guard is name-text specific: frames/themes may use pale colors.
  const frame = buildDesignerItem(deepFrame({ payload: { ...deepFrame().payload, color: '#ffffff' } }), DESIGNER);
  assert.equal(frame.payload.color, '#ffffff');

  // Rows read back from storage get the same protection.
  const row = normalizeStoreCatalogItem(tripleName({
    payload: { color: '#ffffff', color2: '#f59e0b', animation: 'shine' }
  }));
  assert.equal(row.payload.color, undefined);
  assert.equal(row.payload.color2, '#f59e0b');
});

/* ---------------- HTTP publish ---------------- */

test('v15.22 HTTP: publishing a deep design round-trips tokens and drops white name stops', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1522-http-'));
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
  const url = `http://127.0.0.1:${address.port}`;
  const publish = (body) => fetch(`${url}/api/store/${DESIGNER}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const frameRes = await publish(deepFrame());
  assert.equal(frameRes.status, 201);
  const frameBody = await frameRes.json();
  assert.equal(frameBody.item.payload.animation, 'glow');
  assert.equal(frameBody.item.payload.pattern, 'confetti');
  assert.equal(frameBody.item.payload.border, 'ridge');
  assert.equal(frameBody.item.payload.font, 'handwritten');

  const nameRes = await publish(tripleName({
    payload: { color: '#ffffff', color2: '#f59e0b', color3: '#ec4899', secondary: '#39c2d7', animation: 'shine', font: 'handwritten' }
  }));
  assert.equal(nameRes.status, 201);
  const nameBody = await nameRes.json();
  assert.equal(nameBody.item.payload.color, undefined, 'white name color never reaches the catalog');
  assert.equal(nameBody.item.payload.color2, '#f59e0b');
  assert.equal(nameBody.item.payload.color3, '#ec4899');
  assert.equal(nameBody.item.payload.font, 'handwritten');
});

/* ---------------- Client wiring ---------------- */

test('v15.22 client wiring: whitelists, triple-gradient vars, designer controls and CSS', async () => {
  const applied = await read('public/js/store-applied.js');
  assert.match(applied, /--store-name-color2/, 'color2 var applied');
  assert.match(applied, /--store-name-color3/, 'color3 var applied');
  assert.match(applied, /payload\.color2/, 'color2 read from payload');
  assert.match(applied, /'glow', 'wiggle'/, 'applied animations synced');
  assert.match(applied, /'bubbles', 'confetti'/, 'applied patterns synced');
  assert.match(applied, /'ridge', 'groove'/, 'applied borders synced');
  assert.match(applied, /'handwritten'/, 'applied fonts synced');

  const storeJs = await read('public/js/store.js');
  assert.match(storeJs, /'glow', 'wiggle'/, 'store preview animations synced');
  assert.match(storeJs, /--store-name-color2/, 'store preview feeds gradient stops');

  const profilePage = await read('public/js/profile-page.js');
  assert.match(profilePage, /'bounce', 'glow', 'wiggle'/, 'public profile frame/name animations extended');
  assert.match(profilePage, /'handwritten'/, 'public profile handwritten font');

  const designerJs = await read('public/js/designer.js');
  assert.match(designerJs, /designer-name-color2/, 'designer reads color2 input');
  assert.match(designerJs, /color2: state\.nameColor2/, 'payload carries color2');
  assert.match(designerJs, /payload\.color2/, 'published edits restore color2');
  assert.match(designerJs, /isNearWhiteHex/, 'designer contrast warning present');
  assert.match(designerJs, /'wiggle', 'sway', 'twinkle', 'none'/, 'randomize covers new animations');
  assert.match(designerJs, /'bubbles', 'confetti', 'rays', 'stars', 'none'/, 'randomize covers new patterns');
  assert.match(designerJs, /'ridge', 'groove'/, 'randomize covers new borders');

  const designerHtml = await read('public/designer.html');
  for (const value of ['glow', 'wiggle', 'bubbles', 'confetti', 'ridge', 'groove', 'handwritten']) {
    assert.match(designerHtml, new RegExp(`data-value="${value}"`), `designer button ${value}`);
  }
  assert.match(designerHtml, /id="designer-name-color2"/, 'color2 picker present');
  assert.match(designerHtml, /id="designer-name-color3"/, 'color3 picker present');

  const storeCss = await read('public/css/store.css');
  assert.match(storeCss, /@keyframes hush-glow/, 'glow keyframes');
  assert.match(storeCss, /@keyframes hush-wiggle/, 'wiggle keyframes');
  assert.match(storeCss, /body\.store-pattern-bubbles/, 'bubbles pattern on room bar');
  assert.match(storeCss, /body\.store-pattern-confetti/, 'confetti pattern on room bar');
  assert.match(storeCss, /\.store-border-ridge/, 'ridge border');
  assert.match(storeCss, /\.store-border-groove/, 'groove border');
  assert.match(storeCss, /body\.store-font-handwritten/, 'handwritten name font');
  assert.match(storeCss, /--store-name-color2/, 'shine gradient uses color2');
  assert.match(storeCss, /\.public-profile-name\.store-anim-shine/, 'profile shine paints');
  const reducedAt = storeCss.indexOf('@media (prefers-reduced-motion: reduce)', storeCss.indexOf('hush-glow'));
  assert.ok(reducedAt > 0 && /store-anim-glow/.test(storeCss.slice(reducedAt)), 'reduced-motion covers glow');

  const designerCss = await read('public/css/designer.css');
  assert.match(designerCss, /\.designer-anim-glow/, 'designer glow preview');
  assert.match(designerCss, /\.designer-anim-wiggle/, 'designer wiggle preview');
  assert.match(designerCss, /\.designer-pattern-confetti::after/, 'designer confetti preview');
  assert.match(designerCss, /\.designer-border-groove/, 'designer groove preview');
  assert.match(designerCss, /\.font-handwritten/, 'designer handwritten preview');
});

/* ---------------- Version pins ---------------- */

test('v15.22 version pins: 15.27.0 everywhere, designer 1.3.0 tops the libraries log', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.27.0');
  assert.match(await read('src/constants.js'), /HUSH_VERSION = '15\.27\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.27.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.27\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.27\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0');
  assert.equal(libs.entries[0].library, 'designer', 'newest libraries entry documents the designer depth');
  assert.equal(libs.entries[0].version, '1.3.0');
  assert.equal(libs.entries[1].library, 'designer', 'designer 1.2.0 retained below');
  assert.equal(libs.entries[1].version, '1.2.0');
  assert.equal(libs.entries[2].library, 'badges', 'badges entry retained below');
  assert.equal(libs.entries[0].pointsEn.length, libs.entries[0].pointsAr.length);
  assert.ok(libs.entries[0].ts > libs.entries[1].ts, 'entries remain newest-first');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.27\.0"/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.27.0');
  assert.match(await read('public/sw.js'), /hush-shell-v30/, 'SW shell bumped');
});
