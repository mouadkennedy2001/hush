import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeStoreCatalogItem,
  buildDesignerItem,
  STORE_ANIMATIONS,
  STORE_PATTERNS,
  STORE_BORDERS
} from '../src/store-catalog.js';
import {
  LocalHushStoreStore,
  SupabaseHushStoreStore,
  COIN_ACHIEVEMENTS,
  designerCommission
} from '../src/store-store.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const DESIGNER = 'dev-designer-1510';
const BUYER = 'dev-buyer-15100';

function coinFrame(overrides = {}) {
  return {
    id: 'orbit-bounce-frame',
    type: 'avatar-frame',
    nameEn: 'Orbit bounce frame',
    nameAr: 'إطار أوربت مرتد',
    descriptionEn: 'A bouncing orbit ring.',
    descriptionAr: 'حلقة دوّارة مرتدة.',
    price: 'coins',
    priceCoins: 3,
    payload: {
      color: '#22d3ee',
      accent: '#e879f9',
      glow: 'rgba(34, 211, 238, 0.5)',
      animation: 'bounce',
      pattern: 'waves',
      border: 'double',
      font: 'bold'
    },
    ...overrides
  };
}

/* ---------------- Catalog deep layers + commission math ---------------- */

test('v15.10 catalog keeps bounce/waves/border layers and drops unsafe tokens', () => {
  assert.ok(STORE_ANIMATIONS.includes('bounce'));
  assert.ok(STORE_PATTERNS.includes('waves'));
  assert.ok(STORE_BORDERS.includes('dashed'));
  const item = normalizeStoreCatalogItem(coinFrame({
    payload: { ...coinFrame().payload, animation: 'bounce', pattern: 'waves', border: 'dashed', evil: 'x' }
  }));
  assert.equal(item.payload.animation, 'bounce');
  assert.equal(item.payload.pattern, 'waves');
  assert.equal(item.payload.border, 'dashed');
  assert.equal(item.payload.evil, undefined);
  const built = buildDesignerItem(coinFrame(), DESIGNER);
  assert.equal(built.payload.border, 'double');
  assert.equal(built.payload.animation, 'bounce');
});

test('v15.10 designer commission is 80% rounded down with a 1-coin floor', () => {
  assert.equal(designerCommission(0), 0);
  assert.equal(designerCommission(1), 1);
  assert.equal(designerCommission(3), 2);
  assert.equal(designerCommission(10), 8);
  assert.equal(designerCommission(999), 799);
  assert.equal(COIN_ACHIEVEMENTS['first-purchase'], 1);
  assert.equal(COIN_ACHIEVEMENTS['first-sale'], 2);
  assert.equal(COIN_ACHIEVEMENTS['first-refund'], 1);
  assert.equal(COIN_ACHIEVEMENTS['first-equip'], 1);
  assert.equal(COIN_ACHIEVEMENTS['collector-5'], 2);
  assert.equal(COIN_ACHIEVEMENTS['seller-5'], 3);
});

/* ---------------- Local store: commission, refund, history, stats, edit ---------------- */

test('v15.10 local: sale pays commission, refund claws it back, history/stats/edit work', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1510-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await store.init();

  const published = await store.publish(DESIGNER, coinFrame());
  assert.equal(published.wallet.balance, 2, 'first-publish +2');

  // Buyer earns enough deterministically: ad(s) + two achievements >= 3.
  await store.claimAdReward(BUYER);
  await store.grantAchievement(BUYER, 'first-profile');
  await store.grantAchievement(BUYER, 'first-claim');
  const beforeBuy = (await store.getWallet(BUYER)).balance;
  assert.ok(beforeBuy >= 3, `buyer balance ${beforeBuy} affords the 3-coin frame`);

  const profile = await store.claim(BUYER, 'orbit-bounce-frame');
  assert.ok(profile.ownedItemIds.includes('orbit-bounce-frame'));
  // Buyer: -3 price, +1 first-purchase achievement (granted by the claim).
  assert.equal((await store.getWallet(BUYER)).balance, beforeBuy - 3 + 1);
  // Designer: +2 publish, +2 commission (80% of 3), +2 first-sale.
  assert.equal((await store.getWallet(DESIGNER)).balance, 6);

  const stats = await store.getDesignerStats(DESIGNER);
  assert.equal(stats.itemCount, 1);
  assert.equal(stats.totalSales, 1);
  assert.equal(stats.grossCoins, 3);
  assert.equal(stats.commissionCoins, 2);
  assert.equal(stats.items[0].id, 'orbit-bounce-frame');

  const buyerHistory = await store.getCoinHistory(BUYER, 50);
  assert.ok(buyerHistory.some((e) => e.reason === 'purchase' && e.delta === -3 && e.refId === 'orbit-bounce-frame'));
  assert.ok(buyerHistory.some((e) => e.reason === 'achievement:first-purchase' && e.delta === 1));
  const designerHistory = await store.getCoinHistory(DESIGNER, 50);
  assert.ok(designerHistory.some((e) => e.reason === 'sale-commission' && e.delta === 2));

  // Only the designer may edit a published design.
  await assert.rejects(
    () => store.updateDesignerItem(BUYER, 'orbit-bounce-frame', { priceCoins: 1 }),
    (e) => e.code === 'not-designer'
  );
  const updated = await store.updateDesignerItem(DESIGNER, 'orbit-bounce-frame', {
    nameEn: 'Orbit bounce frame HD',
    priceCoins: 3
  });
  assert.equal(updated.item.nameEn, 'Orbit bounce frame HD');
  assert.equal(updated.item.salesCount, 1, 'sales count survives an edit');

  // Refund: buyer repaid in full (+ first-refund +1), commission clawed
  // back from the designer, ownership and the sale counter removed.
  const afterBuy = (await store.getWallet(BUYER)).balance;
  const refunded = await store.refund(BUYER, 'orbit-bounce-frame');
  assert.equal(refunded.refundedCoins, 3);
  assert.equal(refunded.commissionClawed, 2);
  assert.equal(refunded.wallet.balance, afterBuy + 3 + 1);
  assert.equal((await store.getWallet(DESIGNER)).balance, 4);
  assert.ok(!refunded.profile.ownedItemIds.includes('orbit-bounce-frame'));
  assert.equal((await store.getCatalog()).find((i) => i.id === 'orbit-bounce-frame').salesCount, 0);
  const refundHistory = await store.getCoinHistory(BUYER, 50);
  assert.ok(refundHistory.some((e) => e.reason === 'refund' && e.delta === 3));
  // A second refund of the same purchase is refused.
  await assert.rejects(() => store.refund(BUYER, 'orbit-bounce-frame'), (e) => e.code === 'not-owned');

  // Free items cannot be refunded.
  await store.claim(BUYER, 'aurora-ring');
  await assert.rejects(() => store.refund(BUYER, 'aurora-ring'), (e) => e.code === 'not-purchased');

  // first-equip achievement grants once.
  const equipGrant = await store.grantAchievement(BUYER, 'first-equip');
  assert.equal(equipGrant.granted, true);
  assert.equal((await store.grantAchievement(BUYER, 'first-equip')).granted, false);
});

/* ---------------- Supabase store (mock with delete support) ---------------- */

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
  order() { return this; }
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
    if (this.table === 'hush_store_coin_events') return `event-${row.device_id}-${Math.random()}`;
    return row.device_id;
  }

  execute() {
    const table = this.client.tables[this.table];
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
      hush_store_coin_events: []
    },
    from(table) { return new MockQuery(this, table); }
  };
}

test('v15.10 Supabase: commission on sale, refund clawback, stats and edit', async () => {
  const client = mockClient();
  const store = new SupabaseHushStoreStore({ client, log: { warn() {} } });
  await store.init();

  await store.publish(DESIGNER, coinFrame());
  await store.claimAdReward(BUYER);
  await store.grantAchievement(BUYER, 'first-profile');
  await store.grantAchievement(BUYER, 'first-claim');
  const beforeBuy = (await store.getWallet(BUYER)).balance;
  assert.ok(beforeBuy >= 3);

  await store.claim(BUYER, 'orbit-bounce-frame');
  assert.equal((await store.getWallet(BUYER)).balance, beforeBuy - 3 + 1, 'price + first-purchase');
  assert.equal((await store.getWallet(DESIGNER)).balance, 6, 'publish + commission + first-sale');
  assert.ok(client.tables.hush_store_coin_events.some((e) => e.reason === 'sale-commission' && e.delta === 2));

  const stats = await store.getDesignerStats(DESIGNER);
  assert.equal(stats.totalSales, 1);
  assert.equal(stats.commissionCoins, 2);

  await assert.rejects(
    () => store.updateDesignerItem(BUYER, 'orbit-bounce-frame', { priceCoins: 9 }),
    (e) => e.code === 'not-designer'
  );
  const updated = await store.updateDesignerItem(DESIGNER, 'orbit-bounce-frame', { priceCoins: 4 });
  assert.equal(updated.item.priceCoins, 4);
  assert.equal(updated.item.salesCount, 1);

  // The catalog price was raised to 4 AFTER the sale, but a refund
  // repays what was actually paid (3) — a price raise cannot mint coins.
  const refunded = await store.refund(BUYER, 'orbit-bounce-frame');
  assert.equal(refunded.refundedCoins, 3);
  assert.equal(refunded.commissionClawed, 2, '80% of the 3 coins paid');
  assert.ok(client.tables.hush_store_coin_events.some((e) => e.reason === 'commission-clawback'));
  assert.equal(client.tables.hush_store_claims.some((r) => r.device_id === BUYER && r.item_id === 'orbit-bounce-frame'), false);
  const history = await store.getCoinHistory(BUYER, 50);
  assert.ok(history.some((e) => e.reason === 'refund'));
});

/* ---------------- HTTP API + pages ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1510-http-'));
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

test('v15.10 HTTP: wallet in claim response, history, refund, stats, owner-only update', async (t) => {
  const url = await makeServer(t);
  const post = (device, suffix, body) => fetch(`${url}/api/store/${device}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  assert.equal((await post(DESIGNER, '/publish', coinFrame())).status, 201);
  await post(BUYER, '/coins/ad', {});
  await post(BUYER, '/coins/achievement', { key: 'first-profile' });
  await post(BUYER, '/coins/achievement', { key: 'first-claim' });

  const buyRes = await post(BUYER, '/claim', { itemId: 'orbit-bounce-frame' });
  assert.equal(buyRes.status, 201);
  const buyBody = await buyRes.json();
  assert.ok(buyBody.profile.ownedItemIds.includes('orbit-bounce-frame'));
  assert.equal(typeof buyBody.wallet.balance, 'number', 'claim response carries the wallet');

  const historyRes = await fetch(`${url}/api/store/${BUYER}/coins/history`);
  assert.equal(historyRes.status, 200);
  const history = (await historyRes.json()).events;
  assert.ok(history.some((e) => e.reason === 'purchase' && e.delta === -3));
  assert.ok(history[0] && typeof history[0].delta === 'number');

  const statsRes = await fetch(`${url}/api/store/${DESIGNER}/designer/stats`);
  assert.equal(statsRes.status, 200);
  const stats = (await statsRes.json()).stats;
  assert.equal(stats.totalSales, 1);
  assert.equal(stats.commissionCoins, 2);

  const strangerEdit = await post(BUYER, '/designer/update', { itemId: 'orbit-bounce-frame', priceCoins: 9 });
  assert.equal(strangerEdit.status, 403);
  assert.equal((await strangerEdit.json()).error, 'not-designer');
  const ownerEdit = await post(DESIGNER, '/designer/update', { itemId: 'orbit-bounce-frame', priceCoins: 3 });
  assert.equal(ownerEdit.status, 200);
  assert.equal((await ownerEdit.json()).item.priceCoins, 3);

  const refundRes = await post(BUYER, '/refund', { itemId: 'orbit-bounce-frame' });
  assert.equal(refundRes.status, 200);
  const refundBody = await refundRes.json();
  assert.equal(refundBody.refundedCoins, 3);
  assert.equal(refundBody.commissionClawed, 2);
  assert.ok(!refundBody.profile.ownedItemIds.includes('orbit-bounce-frame'));
  assert.equal(typeof refundBody.wallet.balance, 'number');

  const secondRefund = await post(BUYER, '/refund', { itemId: 'orbit-bounce-frame' });
  assert.equal(secondRefund.status, 403);
  assert.equal((await secondRefund.json()).error, 'not-owned');
});

test('v15.10 pages ship animated ads, confirm dialog, history, templates, stats and editors', async (t) => {
  const url = await makeServer(t);
  const storePage = await (await fetch(`${url}/store`)).text();
  assert.match(storePage, /id="store-confirm-dialog"/, 'buy/refund confirm dialog present');
  assert.match(storePage, /id="store-confirm-yes"/);
  assert.match(storePage, /id="store-confirm-earn"/, 'earn-a-coin path in the dialog');
  assert.match(storePage, /id="store-coin-history"/, 'coin history list present');
  assert.match(storePage, /id="store-history-reload"/);

  const designerPage = await (await fetch(`${url}/designer`)).text();
  assert.match(designerPage, /id="designer-templates"/, 'templates grid present');
  assert.match(designerPage, /data-template="frame"/);
  assert.match(designerPage, /data-template="sound"/);
  assert.match(designerPage, /id="designer-draft-save"/, 'named draft save present');
  assert.match(designerPage, /id="designer-drafts"/);
  assert.match(designerPage, /id="designer-export"/);
  assert.match(designerPage, /id="designer-import-file"/);
  assert.match(designerPage, /id="designer-stats-items"/, 'sales stats present');
  assert.match(designerPage, /id="designer-edit-load"/);
  assert.match(designerPage, /id="designer-update-published"/);
  assert.match(designerPage, /data-value="bounce"/, 'bounce motion offered');
  assert.match(designerPage, /data-value="waves"/, 'waves pattern offered');
  assert.match(designerPage, /id="designer-border"/, 'border layer offered');

  const adsJs = await read('public/js/hush-ads.js');
  assert.match(adsJs, /hush-ad-stage/, 'ad card builds the animated scene');
  assert.match(adsJs, /is-playing/, 'scene plays while watching');
  const adsCss = await read('public/css/hush-ads.css');
  assert.match(adsCss, /hush-ad-stage-sky/, 'scene sky styles present');
  assert.match(adsCss, /hush-ad-coin-bounce/, 'bouncing coin animation present');

  const storeJs = await read('public/js/store.js');
  assert.match(storeJs, /store\.confirmBuyTitle/, 'store confirms purchases by key');
  assert.match(storeJs, /coins\/history/, 'store loads coin history');
  assert.match(storeJs, /'refund'/, 'store calls the refund endpoint');
  assert.match(storeJs, /first-equip/, 'equip grants the first-equip achievement');

  const designerJs = await read('public/js/designer.js');
  assert.match(designerJs, /designer\/stats/, 'designer loads sales stats');
  assert.match(designerJs, /designer\/update/, 'designer updates published designs');
  assert.match(designerJs, /hush:designer-drafts-v1/, 'multiple named drafts persist');
});

/* ---------------- Responsive header fix + version pins ---------------- */

test('v15.10 responsive: brand never wraps, mobile utility rows wrap, deep layer present', async () => {
  const base = await read('public/css/base.css');
  assert.match(base, /\.brand \{[^}]*white-space: nowrap/s, 'brand is nowrap');
  assert.match(base, /\.brand span \{[^}]*overflow-wrap: normal/s, 'brand text ignores body overflow-wrap');
  const landing = await read('public/css/landing.css');
  assert.match(landing, /\.nav-utility \{[^}]*flex-wrap: wrap/s, 'mobile utility row wraps instead of scrolling');
  const mobile = await read('public/css/mobile.css');
  assert.match(mobile, /v15\.10 responsive deep layer/, 'v15.10 layer comment present');
  assert.match(mobile, /\.store-confirm-dialog/, 'confirm dialog sized for phones');
});

test('v15.10 version pins roll forward to 15.25.0 everywhere', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.25.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.25\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.25.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.25\.0:/, 'v15.14.1 entry on top');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.22.0');
  // v15.11 put the responsive entry on top; the v15.10 designer 1.1.0
  // entry remains directly below it.
  assert.ok(
    libs.entries.some((e) => e.library === 'designer' && e.version === '1.1.0'),
    'v15.10 designer 1.1.0 entry retained'
  );
  assert.equal(libs.entries[4].pointsEn.length, libs.entries[4].pointsAr.length);
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.25\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.25.0');
});
