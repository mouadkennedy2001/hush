import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STORE_CATALOG,
  STORE_ANIMATIONS,
  STORE_PATTERNS,
  STORE_BORDERS,
  STORE_FONTS,
  STORE_SHADOWS,
  BADGE_ICON_IDS,
  RETIRED_STORE_ITEM_IDS,
  isRetiredStoreItem,
  getRetiredBadgeItem,
  badgeRarityOf,
  buildDesignerItem,
  normalizeStoreCatalogItem
} from '../src/store-catalog.js';
import { LocalHushStoreStore } from '../src/store-store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const DESIGNER = 'dev-designer-v1527';
const OWNER = 'dev-rainbow-owner';
const STRANGER = 'dev-rainbow-stranger';

const hasCode = (code) => (error) => error?.code === code;

/* ---------------- Rainbow badge retirement ---------------- */

test('v15.27 seed catalog: badge-rainbow is gone and badges are 19 split 12/4/2/1', () => {
  assert.deepEqual(RETIRED_STORE_ITEM_IDS, ['badge-rainbow']);
  assert.equal(isRetiredStoreItem('badge-rainbow'), true);
  assert.equal(isRetiredStoreItem('badge-star'), false);
  assert.deepEqual(getRetiredBadgeItem('badge-rainbow'), {
    id: 'badge-rainbow',
    type: 'badge',
    payload: { rarity: 'rare' }
  });
  assert.equal(getRetiredBadgeItem('badge-star'), null);

  assert.ok(!STORE_CATALOG.some((item) => item.id === 'badge-rainbow'), 'seed catalog has no rainbow badge');
  assert.ok(!BADGE_ICON_IDS.includes('rainbow'), 'rainbow icon left the badge icon whitelist');

  const badges = STORE_CATALOG.filter((item) => item.type === 'badge');
  assert.equal(badges.length, 19);
  const counts = {};
  for (const badge of badges) counts[badgeRarityOf(badge)] = (counts[badgeRarityOf(badge)] || 0) + 1;
  assert.deepEqual(counts, { common: 12, rare: 4, epic: 2, legendary: 1 });
});

test('v15.27 normalize drops badge-rainbow from local and Supabase-shaped rows only', () => {
  assert.equal(normalizeStoreCatalogItem({
    id: 'badge-rainbow',
    type: 'badge',
    nameEn: 'Rainbow',
    nameAr: 'قوس قزح',
    price: 'coins',
    priceCoins: 10,
    payload: { rarity: 'rare', icon: 'star', color: '#aa3366' }
  }), null, 'camelCase local row dropped');

  assert.equal(normalizeStoreCatalogItem({
    id: 'badge-rainbow',
    type: 'badge',
    name_en: 'Rainbow',
    name_ar: 'قوس قزح',
    description_en: 'Old seeded row',
    description_ar: 'صف قديم',
    price: 'coins',
    price_coins: 10,
    payload: { rarity: 'rare', icon: 'star', color: '#aa3366' },
    active: true
  }), null, 'snake_case Supabase row dropped');

  const kept = normalizeStoreCatalogItem({
    id: 'badge-nebula',
    type: 'badge',
    name_en: 'Nebula',
    price_coins: 10,
    payload: { rarity: 'rare', icon: 'star', color: '#aa3366' }
  });
  assert.equal(kept?.id, 'badge-nebula', 'non-retired badges still normalize');
  assert.equal(kept?.priceCoins, 10);
});

test('v15.27 local store: retired badge cannot be claimed/equipped/refunded, but an old owner can sell it back once', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v1527-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'hush-store.json');
  const now = 1798230000000;
  await writeFile(filePath, `${JSON.stringify({
    version: 1,
    catalog: [{
      id: 'badge-rainbow',
      type: 'badge',
      nameEn: 'Rainbow',
      nameAr: 'قوس قزح',
      descriptionEn: 'Retired in v15.27',
      descriptionAr: 'سحبت في v15.27',
      price: 'coins',
      priceCoins: 10,
      designerDeviceId: '',
      salesCount: 3,
      sortOrder: 1699,
      payload: { rarity: 'rare', icon: 'star', color: '#aa3366' }
    }],
    claims: { [OWNER]: ['badge-rainbow'] },
    soldBadges: {},
    profiles: {
      [OWNER]: {
        deviceId: OWNER,
        displayName: 'Old Owner',
        equipped: { badge: 'badge-rainbow' },
        updatedAt: now
      }
    },
    wallets: {
      [OWNER]: {
        deviceId: OWNER,
        balance: 20,
        adDay: '',
        adCount: 0,
        achievements: ['first-badge'],
        updatedAt: now
      }
    },
    coinEvents: [{
      deviceId: OWNER,
      delta: -10,
      reason: 'purchase',
      refId: 'badge-rainbow',
      balanceAfter: 20,
      at: now - 1000
    }]
  }, null, 2)}\n`, 'utf8');

  const silent = { warn() {} };
  const store = new LocalHushStoreStore({ dataDir: dir, log: silent });
  await store.init();

  const catalog = store.catalog();
  assert.ok(!catalog.some((item) => item.id === 'badge-rainbow'), 'saved catalog is filtered on load');
  assert.equal(catalog.filter((item) => item.type === 'badge').length, 19, 'seed badges replace the retired saved row');

  const before = await store.getUser(OWNER);
  assert.ok(!before.ownedItemIds.includes('badge-rainbow'), 'retired badge is not displayed as owned');
  assert.equal(before.equipped.badge, undefined, 'retired badge is not displayed as equipped');

  await assert.rejects(() => store.claim(OWNER, 'badge-rainbow'), hasCode('invalid-item'));
  await assert.rejects(() => store.claim(STRANGER, 'badge-rainbow'), hasCode('invalid-item'));
  await assert.rejects(() => store.equip(OWNER, { itemId: 'badge-rainbow' }), hasCode('invalid-item'));
  await assert.rejects(() => store.refund(OWNER, 'badge-rainbow'), hasCode('invalid-item'));

  const sold = await store.sellBadge(OWNER, 'badge-rainbow');
  assert.equal(sold.paidCoins, 10, 'sell-back reads what was actually paid');
  assert.equal(sold.soldCoins, 5, 'sell-back pays 50% of the price actually paid');
  assert.equal(sold.wallet.balance, 27, '20 coins + 5 sell-back + 2 first-badge-sell achievement');
  assert.ok(!sold.profile.ownedItemIds.includes('badge-rainbow'));
  assert.equal(sold.profile.equipped.badge, undefined, 'sell-back removes the equip');

  await assert.rejects(() => store.sellBadge(OWNER, 'badge-rainbow'), hasCode('not-owned'));
  await assert.rejects(() => store.claim(OWNER, 'badge-rainbow'), hasCode('invalid-item'), 'retired badge can never be bought again');

  const persisted = JSON.parse(await readFile(filePath, 'utf8'));
  assert.deepEqual(persisted.soldBadges[OWNER], ['badge-rainbow'], 'permanent sold record is persisted');
  assert.ok(!persisted.catalog.some((item) => item.id === 'badge-rainbow'));
  assert.ok(!persisted.profiles[OWNER].equipped.badge);
  assert.ok(persisted.coinEvents.some((event) => event.reason === 'badge-sell' && event.refId === 'badge-rainbow' && event.delta === 5));

  const reopened = new LocalHushStoreStore({ dataDir: dir, log: silent });
  await reopened.init();
  assert.ok(!reopened.catalog().some((item) => item.id === 'badge-rainbow'));
  assert.deepEqual(reopened.state.soldBadges[OWNER], ['badge-rainbow'], 'sold record survives reopen');
  await assert.rejects(() => reopened.claim(OWNER, 'badge-rainbow'), hasCode('invalid-item'));
  await assert.rejects(() => reopened.sellBadge(OWNER, 'badge-rainbow'), hasCode('not-owned'));
});

test('v15.27 Supabase migration deactivates badge-rainbow and both backends use the sell-only fallback', async () => {
  const migration = await read('supabase/migrations/20261218000000_hush_retire_rainbow_badge.sql');
  assert.match(migration, /update public\.hush_store_items\s+set active = false\s+where id = 'badge-rainbow';/);
  assert.match(migration, /begin;/);
  assert.match(migration, /commit;/);

  const storeSource = await read('src/store-store.js');
  const sellLookups = storeSource.match(/sellableBadgeOrThrow\(new Map\(catalog\.map\(\(entry\) => \[entry\.id, entry\]\)\), itemIdValue\)/g) || [];
  assert.equal(sellLookups.length, 2, 'Local and Supabase sellBadge both use the retired fallback');
  assert.match(storeSource, /const retired = getRetiredBadgeItem\(itemId\);/);
  assert.match(storeSource, /async claim\(deviceIdValue, itemIdValue\) \{[\s\S]*?const item = catalogItemOrThrow\(new Map\(catalog\.map\(\(entry\) => \[entry\.id, entry\]\)\), itemIdValue\);/);
});

/* ---------------- Designer vocabularies ---------------- */

test('v15.27 server vocabularies gain sway/twinkle, rays/stars, outset, condensed/spaced and shadow', () => {
  assert.deepEqual(STORE_ANIMATIONS, ['none', 'pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle']);
  assert.deepEqual(STORE_PATTERNS, ['none', 'dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars']);
  assert.deepEqual(STORE_BORDERS, ['none', 'solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset']);
  assert.deepEqual(STORE_FONTS, ['inherit', 'bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced']);
  assert.deepEqual(STORE_SHADOWS, ['none', 'soft', 'hard', 'neon']);
});

test('v15.27 buildDesignerItem accepts the new tokens and silently drops unknown tokens', () => {
  const first = buildDesignerItem({
    id: 'violet-sway-name',
    type: 'name-color',
    nameEn: 'Violet Sway',
    priceCoins: 0,
    payload: {
      color: '#7c3aed',
      color2: '#2563eb',
      color3: '#ec4899',
      secondary: '#f59e0b',
      animation: 'sway',
      pattern: 'rays',
      border: 'outset',
      font: 'condensed',
      shadow: 'neon'
    }
  }, DESIGNER);
  assert.equal(first.payload.animation, 'sway');
  assert.equal(first.payload.pattern, 'rays');
  assert.equal(first.payload.border, 'outset');
  assert.equal(first.payload.font, 'condensed');
  assert.equal(first.payload.shadow, 'neon');

  const second = buildDesignerItem({
    id: 'amber-twinkle-name',
    type: 'name-color',
    nameEn: 'Amber Twinkle',
    priceCoins: 5,
    payload: {
      color: '#b45309',
      animation: 'twinkle',
      pattern: 'stars',
      border: 'outset',
      font: 'spaced',
      shadow: 'hard'
    }
  }, DESIGNER);
  assert.equal(second.payload.animation, 'twinkle');
  assert.equal(second.payload.pattern, 'stars');
  assert.equal(second.payload.font, 'spaced');
  assert.equal(second.payload.shadow, 'hard');

  const invalid = buildDesignerItem({
    id: 'clean-invalid-name',
    type: 'name-color',
    nameEn: 'Clean Invalid',
    priceCoins: 0,
    payload: {
      color: '#7c3aed',
      animation: 'moonwalk',
      pattern: 'plaid',
      border: 'wavy',
      font: 'comic',
      shadow: 'glow'
    }
  }, DESIGNER);
  assert.equal(invalid.payload.animation, undefined);
  assert.equal(invalid.payload.pattern, undefined);
  assert.equal(invalid.payload.border, undefined);
  assert.equal(invalid.payload.font, undefined);
  assert.equal(invalid.payload.shadow, undefined);

  const normalized = normalizeStoreCatalogItem({
    id: 'nova-name',
    type: 'name-color',
    name_en: 'Nova',
    payload: {
      color: '#7c3aed',
      animation: 'twinkle',
      pattern: 'stars',
      border: 'outset',
      font: 'spaced',
      shadow: 'soft'
    }
  });
  assert.equal(normalized.payload.animation, 'twinkle');
  assert.equal(normalized.payload.pattern, 'stars');
  assert.equal(normalized.payload.border, 'outset');
  assert.equal(normalized.payload.font, 'spaced');
  assert.equal(normalized.payload.shadow, 'soft', 'shadow survives catalog normalization');
});

test('v15.27 client whitelists mirror every new designer token', async () => {
  const applied = await read('public/js/store-applied.js');
  assert.match(applied, /const STORE_ANIMATIONS = new Set\(\['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle'\]\);/);
  assert.match(applied, /const STORE_PATTERNS = new Set\(\['dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars'\]\);/);
  assert.match(applied, /const STORE_BORDERS = new Set\(\['solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset'\]\);/);
  assert.match(applied, /const STORE_FONTS = new Set\(\['bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced'\]\);/);
  assert.match(applied, /const STORE_SHADOWS = new Set\(\['soft', 'hard', 'neon'\]\);/);
  assert.match(applied, /STORE_SHADOWS\.has\(shadow\)\) body\.classList\.add\(`store-shadow-\$\{shadow\}`\)/);

  const store = await read('public/js/store.js');
  assert.match(store, /const ANIMATIONS = new Set\(\[[^\]]*'sway', 'twinkle'\]\);/);
  assert.match(store, /const PATTERNS = new Set\(\[[^\]]*'rays', 'stars'\]\);/);
  assert.match(store, /const BORDERS = new Set\(\[[^\]]*'outset'\]\);/);
  assert.match(store, /const FONTS = new Set\(\[[^\]]*'condensed', 'spaced'\]\);/);
  assert.match(store, /const SHADOWS = new Set\(\['soft', 'hard', 'neon'\]\);/);
  assert.match(store, /SHADOWS\.has\(String\(payload\?\.shadow \|\| ''\)\)\) classes\.push\(`store-shadow-\$\{payload\.shadow\}`\)/);

  const profile = await read('public/js/profile-page.js');
  assert.match(profile, /const frameAnim = \[[^\]]*'sway', 'twinkle'\]\.includes/);
  assert.match(profile, /const nameAnim = \[[^\]]*'sway', 'twinkle'\]\.includes/);
  assert.match(profile, /const nameFont = \[[^\]]*'condensed', 'spaced'\]\.includes/);
  assert.match(profile, /store-shadow-\$\{namePayload\.shadow\}/);
});

test('v15.27 designer studio wires the new controls, payload shadow, sanitizer, preview and round-trip', async () => {
  const html = await read('public/designer.html');
  for (const value of ['sway', 'twinkle', 'rays', 'stars', 'outset', 'condensed', 'spaced', 'soft', 'hard', 'neon']) {
    assert.match(html, new RegExp(`data-value="${value}"`), `designer control for ${value}`);
  }
  assert.match(html, /id="designer-shadow" role="group" aria-label="Text shadow"/);

  const designer = await read('public/js/designer.js');
  assert.match(designer, /const DESIGNER_ANIMATIONS = new Set\(\[[^\]]*'sway', 'twinkle'\]\);/);
  assert.match(designer, /const DESIGNER_PATTERNS = new Set\(\[[^\]]*'rays', 'stars'\]\);/);
  assert.match(designer, /const DESIGNER_BORDERS = new Set\(\[[^\]]*'outset'\]\);/);
  assert.match(designer, /const DESIGNER_FONTS = new Set\(\[[^\]]*'condensed', 'spaced'\]\);/);
  assert.match(designer, /const DESIGNER_SHADOWS = new Set\(\['none', 'soft', 'hard', 'neon'\]\);/);
  assert.match(designer, /state\.shadow = segValue\('designer-shadow'\) \|\| 'none';/);
  assert.match(designer, /setSegValue\('designer-shadow', state\.shadow \|\| 'none'\);/);
  assert.match(designer, /wireSegmented\('designer-shadow', \(value\) => \{ state\.shadow = value; \}\);/);
  assert.match(designer, /\.\.\.\(state\.shadow && state\.shadow !== 'none' \? \{ shadow: state\.shadow \} : \{\}\)/);
  assert.match(designer, /shadow: cleanEnumValue\(raw\.shadow, DESIGNER_SHADOWS, base\.shadow\)/);
  assert.match(designer, /if \(payload\.shadow\) next\.shadow = payload\.shadow;/);
  assert.match(designer, /const shadows = \['none', 'soft', 'hard', 'neon'\];/);
  assert.match(designer, /state\.shadow = shadows\[Math\.floor\(Math\.random\(\) \* shadows\.length\)\];/);
  assert.match(designer, /shadowPresets = \{[\s\S]*soft:[\s\S]*hard:[\s\S]*neon:/);
  assert.match(designer, /els\.previewName\.style\.textShadow = state\.type === 'name-color' && shadowPresets\[state\.shadow\]/);
  assert.match(designer, /shadow: 'soft'/, 'complete-name template ships a soft shadow');
});

test('v15.27 CSS paints the new motion, patterns, outset borders, fonts and shadows with reduced-motion coverage', async () => {
  const storeCss = await read('public/css/store.css');
  assert.match(storeCss, /@keyframes hush-sway \{/);
  assert.match(storeCss, /@keyframes hush-twinkle \{/);
  assert.match(storeCss, /body\.store-pattern-rays \.room-bar::after \{[\s\S]*repeating-conic-gradient/);
  assert.match(storeCss, /body\.store-pattern-stars \.room-bar::after \{[\s\S]*radial-gradient\(1\.8px 1\.8px/);
  assert.match(storeCss, /\.store-border-outset \{ outline-style: outset; \}/);
  assert.match(storeCss, /body\.store-font-condensed \{|body\.store-font-condensed \.message\.is-self \.message-author,/);
  assert.match(storeCss, /body\.store-font-spaced \.message\.is-self \.message-author,/);
  assert.match(storeCss, /body\.store-shadow-soft \.message\.is-self \.message-author,/);
  assert.match(storeCss, /body\.store-shadow-hard \.message\.is-self \.message-author,/);
  assert.match(storeCss, /body\.store-shadow-neon \.message\.is-self \.message-author,/);
  assert.match(storeCss, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*\.store-anim-sway,[\s\S]*\.store-anim-twinkle \{ animation: none; \}/);

  const designerCss = await read('public/css/designer.css');
  assert.match(designerCss, /\.designer-anim-sway \{ animation: hush-sway/);
  assert.match(designerCss, /\.designer-anim-twinkle \{ animation: hush-twinkle/);
  assert.match(designerCss, /\.designer-pattern-rays::after \{/);
  assert.match(designerCss, /\.designer-pattern-stars::after \{/);
  assert.match(designerCss, /\.designer-border-outset \{ outline-style: outset; \}/);
  assert.match(designerCss, /\.font-condensed \{ font-family: "Arial Narrow"/);
  assert.match(designerCss, /\.font-spaced \{ letter-spacing: 0\.22em !important;/);
});

/* ---------------- Responsiveness ---------------- */

test('v15.27 responsive rules: two-column store grids, 44px small controls, pinned text size and clipped page overflow', async () => {
  const storeCss = await read('public/css/store.css');
  assert.match(storeCss, /@media \(max-width: 640px\) \{[\s\S]*\.store-grid \{[\s\S]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(storeCss, /\.public-profile-items \{[\s\S]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(storeCss, /@media \(max-width: 340px\) \{[\s\S]*\.store-grid,\s*\.public-profile-items \{[\s\S]*grid-template-columns: 1fr;/);

  const mobileCss = await read('public/css/mobile.css');
  assert.match(mobileCss, /@media \(pointer: coarse\) \{[\s\S]*\.btn-sm,\s*\.lang-toggle,\s*\.theme-toggle,\s*\.lang-toggle-sm,\s*\.theme-toggle-sm \{ min-height: 44px; \}/);

  const baseCss = await read('public/css/base.css');
  assert.match(baseCss, /-webkit-text-size-adjust: 100%;\s*text-size-adjust: 100%;/);
  assert.match(baseCss, /body \{[\s\S]*overflow-x: clip;/);

  const designerCss = await read('public/css/designer.css');
  assert.match(designerCss, /@media \(max-width: 420px\) \{[\s\S]*\.designer-shell \{ width: calc\(100% - 16px\); \}/);
  assert.match(designerCss, /\.designer-seg button \{ flex: 1 1 30%; padding-inline: 8px; \}/);
});

/* ---------------- Version pins ---------------- */

test('v15.27 version pins: 15.28.0 everywhere, shell v30, designer 1.3.0 tops the libraries log', async () => {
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
  assert.match(changelog.entries[1].titleEn, /^v15\.27\.0:/);

  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0');
  assert.equal(libs.entries[0].library, 'designer');
  assert.equal(libs.entries[0].version, '1.3.0');
  assert.equal(libs.entries[1].library, 'designer');
  assert.equal(libs.entries[1].version, '1.2.0');
  assert.equal(libs.entries[2].library, 'badges');
  assert.equal(libs.entries[2].version, '1.0.0');
  assert.equal(libs.entries[3].library, 'steam');
  assert.equal(libs.entries[3].version, '1.0.0');
  assert.equal(libs.entries[0].ts, 1798230000000);
});
