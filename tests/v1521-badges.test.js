import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STORE_CATALOG,
  STORE_TYPES,
  BADGE_RARITIES,
  BADGE_ICON_IDS,
  badgeSellPrice,
  badgeRarityOf,
  buildDesignerItem,
  normalizeStoreCatalogItem
} from '../src/store-catalog.js';
import {
  LocalHushStoreStore,
  SupabaseHushStoreStore,
  latestOpenPurchaseCoins
} from '../src/store-store.js';
import { CUSTOM_EMOJI_SET } from '../src/constants.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const BUYER = 'dev-badge-buyer-01';
const REFUNDER = 'dev-badge-refund-1';

/* ---------------- Catalog + rarity math ---------------- */

// v15.27: the rainbow badge was retired — 19 badges remain (see v1527 tests).
test('v15.21 badge catalog: 19 badges split 12/4/2/1 across rarity tiers', () => {
  assert.ok(STORE_TYPES.some((t) => t.id === 'badge'), 'badge is a store type');
  const badges = STORE_CATALOG.filter((i) => i.type === 'badge');
  assert.equal(badges.length, 19);

  const counts = {};
  for (const badge of badges) counts[badgeRarityOf(badge)] = (counts[badgeRarityOf(badge)] || 0) + 1;
  assert.deepEqual(counts, { common: 12, rare: 4, epic: 2, legendary: 1 });
  assert.equal(
    Object.values(BADGE_RARITIES).reduce((sum, t) => sum + t.percent, 0),
    100,
    'tier percents sum to 100'
  );
  for (const badge of badges) {
    const tier = BADGE_RARITIES[badgeRarityOf(badge)];
    assert.equal(badge.price, 'coins', `${badge.id} is coin-priced`);
    assert.equal(badge.priceCoins, tier.priceCoins, `${badge.id} priced by tier`);
    assert.equal(badge.designerDeviceId, '', `${badge.id} is official`);
    assert.ok(badge.nameEn && badge.nameAr, `${badge.id} bilingual`);
    assert.ok(BADGE_ICON_IDS.includes(badge.payload.icon), `${badge.id} icon whitelisted`);
    assert.ok(CUSTOM_EMOJI_SET.has(badge.payload.icon), `${badge.id} icon is a real site emoji`);
    assert.match(badge.payload.color, /^#[0-9a-f]{6}$/i, `${badge.id} color`);
  }
});

test('v15.21 badgeSellPrice is always half of paid and always less than paid', () => {
  assert.equal(badgeSellPrice(4), 2);
  assert.equal(badgeSellPrice(10), 5);
  assert.equal(badgeSellPrice(25), 12);
  assert.equal(badgeSellPrice(60), 30);
  assert.equal(badgeSellPrice(1), 0, 'a 1-coin price cannot be sold back at a profit-free discount');
  assert.equal(badgeSellPrice(0), 0);
  for (let paid = 2; paid <= 999; paid += 1) {
    const sell = badgeSellPrice(paid);
    assert.ok(sell >= 1 && sell < paid, `paid ${paid} -> sell ${sell}`);
  }
});

test('v15.21 badge payloads are cleaned and designers cannot publish badges', () => {
  const cleaned = normalizeStoreCatalogItem({
    id: 'badge-custom', type: 'badge', name_en: 'Custom', price: 'free', price_coins: 0,
    payload: { rarity: 'mythic', icon: '<script>', color: 'red', accent: '#123456' }
  });
  assert.equal(cleaned.payload.rarity, 'common', 'unknown rarity falls back to common');
  assert.equal(cleaned.payload.icon, undefined, 'unsafe icon dropped');
  assert.equal(cleaned.payload.color, undefined, 'non-hex color dropped');
  assert.equal(cleaned.payload.accent, '#123456');
  assert.equal(cleaned.price, 'coins', 'badge without a price takes its tier price');
  assert.equal(cleaned.priceCoins, 4);

  const legendary = normalizeStoreCatalogItem({
    id: 'badge-legend-x', type: 'badge', name_en: 'L', payload: { rarity: 'legendary', icon: 'crown' }
  });
  assert.equal(legendary.priceCoins, 60);
  assert.equal(legendary.payload.icon, 'crown');

  assert.throws(
    () => buildDesignerItem({
      id: 'badge-mine', type: 'badge', nameEn: 'Mine', priceCoins: 5,
      payload: { rarity: 'legendary', icon: 'crown', color: '#f59e0b' }
    }, BUYER),
    (e) => e.code === 'invalid-type',
    'designers cannot mint badges'
  );
});

test('v15.21 latestOpenPurchaseCoins follows purchase/refund/sell ledger order', () => {
  const ev = (reason, delta, refId = 'badge-star') => ({ reason, delta, refId });
  assert.equal(latestOpenPurchaseCoins([], 'badge-star'), 0);
  assert.equal(latestOpenPurchaseCoins([ev('purchase', -4)], 'badge-star'), 4);
  assert.equal(latestOpenPurchaseCoins([ev('purchase', -4), ev('refund', 4)], 'badge-star'), 0);
  assert.equal(
    latestOpenPurchaseCoins([ev('purchase', -4), ev('refund', 4), ev('purchase', -4)], 'badge-star'),
    4,
    're-purchase after a refund is open again'
  );
  assert.equal(latestOpenPurchaseCoins([ev('purchase', -4), ev('badge-sell', 2)], 'badge-star'), 0);
  assert.equal(latestOpenPurchaseCoins([ev('purchase', -4, 'badge-heart')], 'badge-star'), 0);
  assert.equal(latestOpenPurchaseCoins([ev('purchase', -10)], 'badge-star'), 10, 'paid amount, not catalog price');
});

/* ---------------- Local store flow ---------------- */

async function fundedLocalStore(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-badges-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await store.init();
  return { dir, store };
}

async function fundCoins(store, deviceId, keys) {
  for (const key of keys) await store.grantAchievement(deviceId, key);
}

test('v15.21 local: buy, equip, sell once at half price, never buy again', async (t) => {
  const { dir, store } = await fundedLocalStore(t);
  await fundCoins(store, BUYER, ['first-profile', 'first-claim', 'first-purchase', 'first-equip']);
  assert.equal((await store.getWallet(BUYER)).balance, 4);

  await assert.rejects(() => store.sellBadge(BUYER, 'badge-star'), (e) => e.code === 'not-owned');

  let profile = await store.claim(BUYER, 'badge-star');
  assert.deepEqual(profile.soldBadgeIds, []);
  assert.ok(profile.ownedItemIds.includes('badge-star'));
  assert.ok((await store.getWallet(BUYER)).achievements.includes('first-badge'));

  profile = await store.equip(BUYER, { itemId: 'badge-star' });
  assert.equal(profile.equipped.badge, 'badge-star');
  assert.equal(profile.equippedItems.badge.payload.rarity, 'common');

  await assert.rejects(() => store.sellBadge(BUYER, 'aurora-ring'), (e) => e.code === 'not-badge');

  const balanceBefore = (await store.getWallet(BUYER)).balance;
  const sold = await store.sellBadge(BUYER, 'badge-star');
  assert.equal(sold.paidCoins, 4);
  assert.equal(sold.soldCoins, 2, 'half of the price actually paid');
  assert.ok(!sold.profile.ownedItemIds.includes('badge-star'), 'ownership removed');
  assert.equal(sold.profile.equipped.badge, undefined, 'equip removed on sell');
  assert.deepEqual(sold.profile.soldBadgeIds, ['badge-star']);
  assert.equal(sold.wallet.balance, balanceBefore + 2 + 2, 'payout plus first-badge-sell achievement');

  await assert.rejects(() => store.sellBadge(BUYER, 'badge-star'), (e) => e.code === 'not-owned');
  await assert.rejects(() => store.claim(BUYER, 'badge-star'), (e) => e.code === 'badge-sold');

  const events = await store.getCoinHistory(BUYER, 50);
  assert.ok(events.some((e) => e.reason === 'badge-sell' && e.refId === 'badge-star' && e.delta === 2));

  // The sold record is permanent across restarts.
  const reopened = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await reopened.init();
  const again = await reopened.getUser(BUYER);
  assert.deepEqual(again.soldBadgeIds, ['badge-star']);
  await assert.rejects(() => reopened.claim(BUYER, 'badge-star'), (e) => e.code === 'badge-sold');
});

test('v15.21 local: a full refund is not a sell — badge can be re-bought, then sold', async (t) => {
  const { store } = await fundedLocalStore(t);
  await fundCoins(store, REFUNDER, ['first-profile', 'first-claim', 'first-purchase', 'first-equip']);
  await store.claim(REFUNDER, 'badge-heart');
  const refunded = await store.refund(REFUNDER, 'badge-heart');
  assert.equal(refunded.refundedCoins, 4, 'refund repays the full price paid');
  assert.deepEqual(refunded.profile.soldBadgeIds, [], 'refund does not burn the badge');

  await store.claim(REFUNDER, 'badge-heart');
  const sold = await store.sellBadge(REFUNDER, 'badge-heart');
  assert.equal(sold.soldCoins, 2);
  await assert.rejects(() => store.claim(REFUNDER, 'badge-heart'), (e) => e.code === 'badge-sold');
});

/* ---------------- Supabase store flow (mock client) ---------------- */

class MockQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.op = null;
    this.value = undefined;
    this.single = false;
  }

  select() { return this; }
  limit() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  upsert(value) { this.op = 'upsert'; this.value = value; return this; }
  insert(value) { this.op = 'insert'; this.value = value; return this; }
  update(value) { this.op = 'update'; this.value = value; return this; }
  delete() { this.op = 'delete'; return this; }
  maybeSingle() { this.single = true; return this; }

  rows() {
    return (this.client.tables[this.table] || []).filter((row) => this.filters.every((f) => f(row)));
  }

  keyOf(row) {
    if (this.table === 'hush_store_items') return row.id;
    if (this.table === 'hush_store_claims') return `${row.device_id}|${row.item_id}`;
    if (this.table === 'hush_store_sold_badges') return `${row.device_id}|${row.item_id}`;
    if (this.table === 'hush_store_coin_events') return `event-${Math.random()}`;
    return row.device_id;
  }

  execute() {
    const table = this.client.tables[this.table] || (this.client.tables[this.table] = []);
    if (this.op === 'upsert') {
      for (const value of Array.isArray(this.value) ? this.value : [this.value]) {
        const key = this.keyOf(value);
        const index = table.findIndex((row) => this.keyOf(row) === key);
        if (index >= 0) table[index] = { ...table[index], ...value };
        else table.push({ ...value });
      }
      return { data: null, error: null };
    }
    if (this.op === 'insert') {
      for (const value of Array.isArray(this.value) ? this.value : [this.value]) table.push({ ...value });
      return { data: null, error: null };
    }
    if (this.op === 'update') {
      for (const row of this.rows()) Object.assign(row, this.value);
      return { data: null, error: null };
    }
    if (this.op === 'delete') {
      const doomed = new Set(this.rows());
      this.client.tables[this.table] = table.filter((row) => !doomed.has(row));
      return { data: null, error: null };
    }
    const rows = structuredClone(this.rows());
    if (this.single) return { data: rows[0] || null, error: null };
    return { data: rows, error: null };
  }

  then(onFulfilled, onRejected) {
    return Promise.resolve().then(() => this.execute()).then(onFulfilled, onRejected);
  }
}

function mockClient() {
  return {
    tables: {
      hush_store_items: [],
      hush_store_claims: [],
      hush_store_profiles: [],
      hush_store_wallets: [],
      hush_store_coin_events: [],
      hush_store_sold_badges: []
    },
    from(table) { return new MockQuery(this, table); }
  };
}

test('v15.21 Supabase: sell once at half paid, permanent sold row blocks re-buy', async () => {
  const client = mockClient();
  const store = new SupabaseHushStoreStore({ client, log: { warn() {} } });
  await store.init();
  // v15.27: badge-rainbow retired, so the planted seed catalog is 37 rows.
  assert.equal(client.tables.hush_store_items.length, 37, 'seed catalog incl. badges planted');

  await fundCoins(store, BUYER, ['first-profile', 'first-claim', 'first-purchase', 'first-equip']);
  await store.claim(BUYER, 'badge-star');
  await store.equip(BUYER, { itemId: 'badge-star' });

  const sold = await store.sellBadge(BUYER, 'badge-star');
  assert.equal(sold.paidCoins, 4);
  assert.equal(sold.soldCoins, 2);
  assert.deepEqual(sold.profile.soldBadgeIds, ['badge-star']);
  assert.equal(sold.profile.equipped.badge, undefined);

  const soldRows = client.tables.hush_store_sold_badges;
  assert.equal(soldRows.length, 1);
  assert.equal(soldRows[0].device_id, BUYER);
  assert.equal(soldRows[0].item_id, 'badge-star');
  assert.equal(soldRows[0].price_paid, 4);
  assert.equal(soldRows[0].sell_price, 2);
  assert.ok(!client.tables.hush_store_claims.some((r) => r.item_id === 'badge-star'), 'claim row removed');

  await assert.rejects(() => store.claim(BUYER, 'badge-star'), (e) => e.code === 'badge-sold');
  await assert.rejects(() => store.sellBadge(BUYER, 'badge-star'), (e) => e.code === 'not-owned');
  await assert.rejects(() => store.sellBadge(BUYER, 'aurora-ring'), (e) => e.code === 'not-badge');
});

/* ---------------- HTTP API ---------------- */

test('v15.21 HTTP: POST /badge/sell happy path and typed errors', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-badges-http-'));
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
  const post = (suffix, body) => fetch(`${url}/api/store/${BUYER}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  await fundCoins(hushStore, BUYER, ['first-profile', 'first-claim', 'first-purchase', 'first-equip']);
  const claimRes = await post('/claim', { itemId: 'badge-star' });
  assert.equal(claimRes.status, 201);

  const sellRes = await post('/badge/sell', { itemId: 'badge-star' });
  assert.equal(sellRes.status, 200);
  const sold = await sellRes.json();
  assert.equal(sold.soldCoins, 2);
  assert.equal(sold.paidCoins, 4);
  assert.deepEqual(sold.profile.soldBadgeIds, ['badge-star']);

  const rebuy = await post('/claim', { itemId: 'badge-star' });
  assert.equal(rebuy.status, 409);
  assert.equal((await rebuy.json()).error, 'badge-sold');

  await post('/claim', { itemId: 'aurora-ring' });
  const notBadge = await post('/badge/sell', { itemId: 'aurora-ring' });
  assert.equal(notBadge.status, 400);
  assert.equal((await notBadge.json()).error, 'not-badge');

  const notOwned = await post('/badge/sell', { itemId: 'badge-heart' });
  assert.equal(notOwned.status, 403);
  assert.equal((await notOwned.json()).error, 'not-owned');
});

/* ---------------- Client wiring + migration + pins ---------------- */

test('v15.21 client wiring: sell flow, rarity chips, equipped display', async () => {
  const storeJs = await read('public/js/store.js');
  assert.match(storeJs, /\/badge\/sell/, 'store sells via the badge endpoint');
  assert.match(storeJs, /store\.sellBadge/, 'sell button label key');
  assert.match(storeJs, /soldBadgeIds/, 'sold badges rendered as gone');
  assert.match(storeJs, /store-rarity--/, 'rarity chip class');
  assert.match(storeJs, /badgeSellCoins/, 'half-price payout preview');

  const applied = await read('public/js/store-applied.js');
  assert.match(applied, /--store-badge-color/, 'equipped badge color var applied');

  const profilePage = await read('public/js/profile-page.js');
  assert.match(profilePage, /store-equipped-badge-chip/, 'public profile shows the equipped badge');

  const css = await read('public/css/store.css');
  assert.match(css, /\.store-rarity--legendary/, 'legendary tier styled');
  assert.match(css, /body\.store-equipped-badge .*message-author::after/, 'own room names get the badge pill');

  const ui = await read('public/js/i18n/ui.js');
  for (const key of ['store.rarityCommon', 'store.rarityRare', 'store.rarityEpic', 'store.rarityLegendary', 'store.sellBadge', 'store.badgeSoldState', 'store.reasonBadgeSell']) {
    assert.match(ui, new RegExp(`'${key}'`), `${key} translated`);
  }

  const storeHtml = await read('public/store.html');
  assert.match(storeHtml, /data-filter="badge"/, 'badge filter tab present');

  const libsLog = await read('public/js/libraries-log.js');
  assert.match(libsLog, /lib === 'badges'/, 'libraries log labels the badges library');
});

test('v15.21 migration creates the sold-badges table with RLS and no public policies', async () => {
  const sql = await read('supabase/migrations/20261216000000_hush_store_badges.sql');
  assert.match(sql, /create table if not exists public\.hush_store_sold_badges/);
  assert.match(sql, /primary key \(device_id, item_id\)/, 'one sold record per badge per device');
  assert.match(sql, /alter table public\.hush_store_sold_badges enable row level security/);
  assert.doesNotMatch(sql, /create policy/i, 'no permissive policies (secret key only)');
});

test('v15.21 version pins: 15.27.0 everywhere, badges 1.0.0 retained below designer 1.3.0', async () => {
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
  assert.equal(libs.entries[2].library, 'badges', 'badges entry retained below designer 1.3.0');
  assert.equal(libs.entries[2].version, '1.0.0');
  assert.equal(libs.entries[3].library, 'steam', 'steam entry retained below');
  assert.equal(libs.entries[2].pointsEn.length, libs.entries[2].pointsAr.length);
  assert.ok(libs.entries[2].ts > libs.entries[3].ts, 'entries remain newest-first');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.27\.0"/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.27.0');
  assert.match(await read('public/sw.js'), /hush-shell-v30/, 'SW shell bumped');
});
