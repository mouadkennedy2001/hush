import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeStoreCatalogItem,
  buildDesignerItem,
  cleanPriceCoins
} from '../src/store-catalog.js';
import {
  LocalHushStoreStore,
  SupabaseHushStoreStore,
  dailyAdLimit,
  adDayKey,
  COIN_ACHIEVEMENTS
} from '../src/store-store.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const DESIGNER = 'dev-designer-1590';
const BUYER = 'dev-buyer-15900';

function coinFrame(overrides = {}) {
  return {
    id: 'neon-orbit-frame',
    type: 'avatar-frame',
    nameEn: 'Neon orbit frame',
    nameAr: 'إطار نيو ن أوربت',
    descriptionEn: 'A spinning neon ring.',
    descriptionAr: 'حلقة نيون دوّارة.',
    price: 'coins',
    priceCoins: 3,
    payload: {
      color: '#22d3ee',
      accent: '#e879f9',
      glow: 'rgba(34, 211, 238, 0.5)',
      animation: 'spin',
      pattern: 'dots',
      font: 'bold',
      evil: '<script>alert(1)</script>',
      background: 'url(javascript:alert(1))'
    },
    ...overrides
  };
}

/* ---------------- Catalog: coins + designer payloads ---------------- */

test('v15.9 catalog honors well-formed coin prices and whitelists designer tokens', () => {
  const item = normalizeStoreCatalogItem(coinFrame());
  assert.equal(item.price, 'coins');
  assert.equal(item.priceCoins, 3);
  assert.equal(item.payload.animation, 'spin');
  assert.equal(item.payload.pattern, 'dots');
  assert.equal(item.payload.font, 'bold');
  assert.equal(item.payload.evil, undefined, 'unknown keys dropped');
  assert.equal(item.payload.background, undefined, 'unsafe gradients dropped');

  // Legacy/unsafe prices stay free; coin price is clamped to 1..999.
  assert.equal(normalizeStoreCatalogItem({ id: 'ok-item', type: 'banner', price: 'paid', priceCoins: 50 }).price, 'free');
  assert.equal(normalizeStoreCatalogItem({ id: 'ok-item', type: 'banner', price: 'coins', priceCoins: 0 }).price, 'free');
  assert.equal(cleanPriceCoins(5000), 999);
  assert.equal(cleanPriceCoins(-4), 0);
  assert.equal(cleanPriceCoins('x'), 0);

  const built = buildDesignerItem(coinFrame(), DESIGNER);
  assert.equal(built.price, 'coins');
  assert.equal(built.designerDeviceId, DESIGNER);
  assert.equal(built.salesCount, 0);
  assert.throws(() => buildDesignerItem(coinFrame({ id: 'Bad Id' }), DESIGNER), (e) => e.code === 'invalid-item');
  assert.throws(() => buildDesignerItem(coinFrame({ type: 'nope' }), DESIGNER), (e) => e.code === 'invalid-type');
  assert.throws(
    () => buildDesignerItem({ id: 'cool-pack', type: 'emoji-pack', nameEn: 'Pack', payload: { emojiIds: ['not-real'] } }, DESIGNER),
    (e) => e.code === 'invalid-payload'
  );
});

test('v15.9 daily ad limit is deterministic 1 or 2 per device/day', () => {
  for (const device of [DESIGNER, BUYER, 'dev-alpha-111', 'dev-beta-2222']) {
    const limit = dailyAdLimit(device, '2026-12-13');
    assert.ok(limit === 1 || limit === 2, `${device} limit ${limit}`);
    assert.equal(dailyAdLimit(device, '2026-12-13'), limit, 'stable within the day');
  }
  assert.equal(adDayKey(new Date('2026-12-13T23:30:00Z')), '2026-12-13');
});

/* ---------------- Local store: wallet, ads, achievements, publish/buy ---------------- */

test('v15.9 local wallet: ad coins capped daily, achievements once, publish earns, buying spends', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-coins-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await store.init();

  // Ad coins: exactly the deterministic daily limit, then ad-limit.
  let wallet = await store.getWallet(BUYER);
  assert.equal(wallet.balance, 0);
  const limit = dailyAdLimit(BUYER, adDayKey());
  assert.equal(wallet.adLimitToday, limit);
  for (let i = 0; i < limit; i += 1) wallet = await store.claimAdReward(BUYER);
  assert.equal(wallet.balance, limit);
  assert.equal(wallet.adRemainingToday, 0);
  await assert.rejects(() => store.claimAdReward(BUYER), (e) => e.code === 'ad-limit');

  // Achievements grant once each.
  const first = await store.grantAchievement(BUYER, 'first-profile');
  assert.equal(first.granted, true);
  assert.equal(first.amount, COIN_ACHIEVEMENTS['first-profile']);
  const again = await store.grantAchievement(BUYER, 'first-profile');
  assert.equal(again.granted, false);
  await assert.rejects(() => store.grantAchievement(BUYER, 'nope'), (e) => e.code === 'invalid-achievement');

  // Designer publishes a 3-coin frame: +2 first-publish, auto-owned, listed.
  const published = await store.publish(DESIGNER, coinFrame());
  assert.equal(published.item.price, 'coins');
  assert.equal(published.item.designerDeviceId, DESIGNER);
  assert.equal(published.wallet.balance, 2);
  assert.ok(published.profile.ownedItemIds.includes('neon-orbit-frame'), 'designer owns their design');
  const catalog = await store.getCatalog();
  assert.equal(catalog.find((i) => i.id === 'neon-orbit-frame').priceCoins, 3);

  // Another designer cannot steal the id.
  await assert.rejects(() => store.publish(BUYER, coinFrame({ nameEn: 'Copycat' })), (e) => e.code === 'item-exists');

  // Buyer spends: balance after ads+achievement may be < 3 → top up until affordable.
  for (;;) {
    const w = await store.getWallet(BUYER);
    if (w.balance >= 3) break;
    // eslint-disable-next-line no-await-in-loop
    await store.grantAchievement(BUYER, 'first-claim').catch(() => {});
    const w2 = await store.getWallet(BUYER);
    if (w2.balance >= 3) break;
    break; // ad-limit reached with <3: use the designer balance path below instead
  }
  let buyerProfile;
  const buyerWallet = await store.getWallet(BUYER);
  if (buyerWallet.balance >= 3) {
    buyerProfile = await store.claim(BUYER, 'neon-orbit-frame');
    assert.ok(buyerProfile.ownedItemIds.includes('neon-orbit-frame'));
    const after = await store.getWallet(BUYER);
    // v15.10: the purchase also grants the one-time first-purchase +1.
    assert.equal(after.balance, buyerWallet.balance - 3 + 1, 'price deducted once (+ first-purchase)');
    // Re-claiming an owned coin item is free (no double charge).
    await store.claim(BUYER, 'neon-orbit-frame');
    assert.equal((await store.getWallet(BUYER)).balance, after.balance);
    const sold = (await store.getCatalog()).find((i) => i.id === 'neon-orbit-frame');
    assert.equal(sold.salesCount, 1, 'sale counted once');
  } else {
    // Deterministic low-income day: buying must refuse with insufficient-coins.
    await assert.rejects(() => store.claim(BUYER, 'neon-orbit-frame'), (e) => e.code === 'insufficient-coins');
    buyerProfile = await store.getUser(BUYER);
    assert.ok(!buyerProfile.ownedItemIds.includes('neon-orbit-frame'));
  }

  // Persistence: wallet + ownership + sales survive a reopen.
  // v15.10: if the buyer bought above, the designer also earned the 80%
  // commission + first-sale bonus, so the balance is at least the +2
  // first-publish coins rather than exactly 2.
  const reopened = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await reopened.init();
  assert.ok((await reopened.getWallet(DESIGNER)).balance >= 2);
  assert.ok((await reopened.getUser(DESIGNER)).ownedItemIds.includes('neon-orbit-frame'));

  // Free seed items never touch the wallet.
  const before = (await reopened.getWallet(BUYER)).balance;
  await reopened.claim(BUYER, 'aurora-ring');
  assert.equal((await reopened.getWallet(BUYER)).balance, before);
});

/* ---------------- Supabase store (extended mock) ---------------- */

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
  maybeSingle() { this.single = true; return this; }

  rows() {
    return (this.client.tables[this.table] || []).filter((row) => this.filters.every((f) => f(row)));
  }

  keyOf(row) {
    if (this.table === 'hush_store_items') return row.id;
    if (this.table === 'hush_store_claims') return `${row.device_id}|${row.item_id}`;
    if (this.table === 'hush_store_coin_events') return `event-${row.device_id}-${row.created_at}-${Math.random()}`;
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

test('v15.9 Supabase store: publish, wallet, ad cap, purchase + sales_count', async () => {
  const client = mockClient();
  const store = new SupabaseHushStoreStore({ client, log: { warn() {} } });
  await store.init();
  assert.equal(client.tables.hush_store_items.length, 37, 'seed catalog still planted (incl. v15.21 badges, minus retired rainbow)');

  const published = await store.publish(DESIGNER, coinFrame());
  assert.equal(published.item.priceCoins, 3);
  assert.equal(published.wallet.balance, 2, 'first-publish achievement granted');
  const row = client.tables.hush_store_items.find((i) => i.id === 'neon-orbit-frame');
  assert.equal(row.price, 'coins');
  assert.equal(row.designer_device_id, DESIGNER);

  // Buyer with 0 coins is refused, then earns + buys.
  await assert.rejects(() => store.claim(BUYER, 'neon-orbit-frame'), (e) => e.code === 'insufficient-coins');
  let wallet = await store.claimAdReward(BUYER);
  assert.equal(wallet.balance, 1);
  await store.grantAchievement(BUYER, 'first-profile');
  await store.grantAchievement(BUYER, 'first-claim');
  const profile = await store.claim(BUYER, 'neon-orbit-frame');
  assert.ok(profile.ownedItemIds.includes('neon-orbit-frame'));
  wallet = await store.getWallet(BUYER);
  // v15.10: the purchase also grants the one-time first-purchase +1.
  assert.equal(wallet.balance, 1, '1 ad + 1 + 1 achievement − 3 price + 1 first-purchase');
  assert.equal(client.tables.hush_store_items.find((i) => i.id === 'neon-orbit-frame').sales_count, 1);
  assert.ok(client.tables.hush_store_coin_events.some((e) => e.reason === 'purchase' && e.delta === -3));
  assert.ok(client.tables.hush_store_coin_events.some((e) => e.reason === 'ad' && e.delta === 1));

  // Ad cap enforced.
  const limit = dailyAdLimit(BUYER, adDayKey());
  for (let i = 1; i < limit; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await store.claimAdReward(BUYER);
  }
  await assert.rejects(() => store.claimAdReward(BUYER), (e) => e.code === 'ad-limit');

  // Free claim still works without touching wallets of a fresh device.
  const fresh = 'dev-fresh-15900';
  await store.claim(fresh, 'violet-name');
  assert.equal((await store.getWallet(fresh)).balance, 0);
});

/* ---------------- HTTP API + pages ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-coins-http-'));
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

test('v15.9 HTTP: publish coin design, catalog credits designer, wallet/ad/achievement/buy flow', async (t) => {
  const url = await makeServer(t);
  const post = (device, suffix, body) => fetch(`${url}/api/store/${device}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  // Designer names their public profile first (for catalog credit).
  const nameRes = await post(DESIGNER, '/profile', { displayName: 'Neon Maker' });
  assert.equal(nameRes.status, 200);

  const publishRes = await post(DESIGNER, '/publish', coinFrame());
  assert.equal(publishRes.status, 201);
  const published = await publishRes.json();
  assert.equal(published.item.price, 'coins');
  assert.equal(published.wallet.balance, 2, 'first-publish coins over HTTP');

  const catalog = await (await fetch(`${url}/api/store/catalog`)).json();
  const listed = catalog.items.find((i) => i.id === 'neon-orbit-frame');
  assert.equal(listed.priceCoins, 3);
  assert.equal(listed.designerDeviceId, DESIGNER);
  assert.equal(listed.designerName, 'Neon Maker', 'catalog credits the designer name');

  // Buyer: 0 coins → 402; earn ad + achievements → buy succeeds.
  const poorBuy = await post(BUYER, '/claim', { itemId: 'neon-orbit-frame' });
  assert.equal(poorBuy.status, 402);
  assert.equal((await poorBuy.json()).error, 'insufficient-coins');

  const walletRes = await fetch(`${url}/api/store/${BUYER}/coins/wallet`);
  assert.equal(walletRes.status, 200);
  assert.equal((await walletRes.json()).wallet.balance, 0);

  const adRes = await post(BUYER, '/coins/ad', {});
  assert.equal(adRes.status, 201);
  assert.equal((await adRes.json()).wallet.balance, 1);

  for (const key of ['first-profile', 'first-claim']) {
    // eslint-disable-next-line no-await-in-loop
    const res = await post(BUYER, '/coins/achievement', { key });
    assert.equal(res.status, 200);
  }
  const buyRes = await post(BUYER, '/claim', { itemId: 'neon-orbit-frame' });
  assert.equal(buyRes.status, 201);
  assert.ok((await buyRes.json()).profile.ownedItemIds.includes('neon-orbit-frame'));

  const dup = await post(BUYER, '/coins/achievement', { key: 'first-profile' });
  assert.equal((await dup.json()).granted, false, 'achievement stays idempotent over HTTP');

  const badPublish = await post(BUYER, '/publish', coinFrame());
  assert.equal(badPublish.status, 409);
  assert.equal((await badPublish.json()).error, 'item-exists');
});

test('v15.9 pages ship Designer + ads wiring and header links', async (t) => {
  const url = await makeServer(t);

  const designerPage = await (await fetch(`${url}/designer`)).text();
  assert.match(designerPage, /id="designer-publish"/);
  assert.match(designerPage, /\/css\/designer\.css/);
  assert.match(designerPage, /\/js\/designer\.js/);
  assert.match(designerPage, /\/js\/hush-ads\.js/);
  assert.match(designerPage, /data-coin-balance/);
  assert.match(designerPage, /data-type="avatar-frame"/);
  assert.match(designerPage, /data-type="sound-pack"/);

  const storePage = await (await fetch(`${url}/store`)).text();
  assert.match(storePage, /href="\/designer"/, 'store links to the designer');
  assert.match(storePage, /data-coin-balance/, 'store shows the coin balance');

  for (const rel of ['public/index.html', 'public/room.html', 'public/server.html']) {
    const html = await read(rel);
    assert.match(html, /href="\/designer"/, `${rel} links to the designer`);
    assert.match(html, /\/js\/hush-ads\.js/, `${rel} loads the ad card`);
    assert.match(html, /\/css\/hush-ads\.css/, `${rel} loads ad card styles`);
  }

  const designerJs = await read('public/js/designer.js');
  assert.match(designerJs, /localStorage/, 'drafts persist locally');
  assert.match(designerJs, /coins\/ad/, 'earn button claims ad coins');
  const adsJs = await read('public/js/hush-ads.js');
  assert.match(adsJs, /coins\/wallet/, 'ad card checks the daily allowance');
  assert.match(adsJs, /coins\/ad/, 'ad card claims the coin');
  const storeJs = await read('public/js/store.js');
  assert.match(storeJs, /insufficient-coins/, 'store explains a short balance');
  assert.match(storeJs, /store\.byDesigner/, 'store credits designers');
});

/* ---------------- Update fix + responsive + migration + version ---------------- */

test('v15.9 desktop update is one Rust command with a resilient JS bridge', async () => {
  const rust = await read('desktop/src-tauri/src/lib.rs');
  assert.match(rust, /async fn install_update/, 'single install_update command');
  assert.match(rust, /spawn_blocking/, 'download runs off the main thread');
  assert.match(rust, /fetch_latest_update_once/, 'check retries through the once-helper');
  assert.match(rust, /1500/, 'installer gets time before the app exits');

  const webUpdate = await read('public/js/app-update.js');
  assert.match(webUpdate, /__TAURI_INTERNALS__/, 'bridge falls back to TAURI_INTERNALS');
  assert.match(webUpdate, /install_update/, 'web banner uses the one-shot command');

  const shell = await read('desktop/src/main.js');
  assert.match(shell, /__TAURI_INTERNALS__/, 'shell page bridge fallback');
  assert.match(shell, /install_update/, 'shell page uses the one-shot command');
  assert.doesNotMatch(shell, /check_for_update'[\s\S]{0,400}window\.open\(STR\.releasesPage/, 'failed manual check no longer auto-opens releases');
});

test('v15.9 responsive layer, migration and version pins', async () => {
  const css = await read('public/css/mobile.css');
  assert.match(css, /v15\.9 responsive deep layer/, 'v15.9 responsive layer present');
  assert.match(css, /\.designer-preview-col \{ position: static/, 'designer preview stacks on small screens');

  const sql = await read('supabase/migrations/20261213000100_hush_store_coins_designer.sql');
  assert.match(sql, /hush_store_wallets/, 'wallets table');
  assert.match(sql, /hush_store_coin_events/, 'coin ledger table');
  assert.match(sql, /price_coins/, 'coin pricing column');
  assert.match(sql, /enable row level security/, 'RLS on');
  assert.doesNotMatch(sql, /create policy/i, 'no permissive policies');

  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.28.0');
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.28.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.28\.0:/);
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0');
  // v15.11's responsive entry now tops the log; the designer entry stays below.
  assert.ok(libs.entries.some((e) => e.library === 'designer' && e.version === '1.1.0'), 'designer 1.1.0 entry retained');
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.28.0');
});
