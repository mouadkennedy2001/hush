import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STORE_CATALOG,
  STORE_TYPES,
  isStoreItemId,
  isStoreType,
  normalizeStoreCatalogItem
} from '../src/store-catalog.js';
import {
  LocalHushStoreStore,
  SupabaseHushStoreStore,
  createHushStoreStore,
  cleanStoreDeviceId
} from '../src/store-store.js';
import { CUSTOM_EMOJI_SET, SOUNDBOARD_SET } from '../src/constants.js';
import { createHushServer } from '../src/app.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));
const DEVICE = 'dev-store-test-1234';

/* ---------------- Catalog ---------------- */

test('v15.8 store catalog is free (badges aside), unique and covers all seven types', () => {
  // v15.21 adds 20 coin-priced rarity badges on top of the 18 free seeds;
  // v15.27 retires badge-rainbow, leaving 37 catalog rows.
  assert.equal(STORE_CATALOG.length, 37);
  assert.equal(new Set(STORE_CATALOG.map((i) => i.id)).size, 37, 'ids unique');
  assert.equal(STORE_TYPES.length, 7);
  for (const item of STORE_CATALOG) {
    if (item.type === 'badge') {
      assert.equal(item.price, 'coins', `${item.id} is a paid badge`);
      assert.ok(item.priceCoins > 0, `${item.id} has a coin price`);
    } else {
      assert.equal(item.price, 'free', `${item.id} is free`);
    }
    assert.ok(isStoreItemId(item.id), `${item.id} id shape`);
    assert.ok(isStoreType(item.type), `${item.id} type valid`);
    assert.ok(item.nameEn && item.nameAr, `${item.id} bilingual name`);
    assert.ok(item.descriptionEn && item.descriptionAr, `${item.id} bilingual description`);
    if (item.type === 'emoji-pack') {
      assert.ok(item.payload.emojiIds.length > 0);
      assert.ok(item.payload.emojiIds.every((id) => CUSTOM_EMOJI_SET.has(id)), `${item.id} emoji ids real`);
    }
    if (item.type === 'sound-pack') {
      assert.ok(item.payload.soundIds.length > 0);
      assert.ok(item.payload.soundIds.every((id) => SOUNDBOARD_SET.has(id)), `${item.id} sound ids real`);
    }
  }
  for (const type of STORE_TYPES) {
    const expected = type.id === 'badge' ? 19 : 3; // v15.27 retired badge-rainbow
    assert.equal(STORE_CATALOG.filter((i) => i.type === type.id).length, expected, `${type.id} has ${expected} items`);
  }
  assert.equal(normalizeStoreCatalogItem({ id: 'Bad Id!', type: 'banner' }), null);
  assert.equal(normalizeStoreCatalogItem({ id: 'ok-item', type: 'nope' }), null);
  const normalized = normalizeStoreCatalogItem({
    id: 'custom-row', type: 'emoji-pack', name_en: 'Custom', price: 'paid',
    payload: { emojiIds: ['smile', 'not-real', '<script>'] }
  });
  assert.equal(normalized.price, 'free', 'price forced free');
  assert.deepEqual(normalized.payload.emojiIds, ['smile'], 'unsafe emoji ids dropped');
});

/* ---------------- Local store ---------------- */

test('v15.8 local store claims, equips, renames and persists to disk', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await store.init();
  assert.equal(store.backend, 'local');
  assert.equal(cleanStoreDeviceId('bad id!'), '');

  let profile = await store.getUser(DEVICE);
  assert.deepEqual(profile.ownedItemIds, []);
  assert.deepEqual(profile.equipped, {});

  await assert.rejects(() => store.equip(DEVICE, { itemId: 'aurora-ring' }), (e) => e.code === 'not-owned');
  await assert.rejects(() => store.claim(DEVICE, 'no-such-item'), (e) => e.code === 'invalid-item');
  await assert.rejects(() => store.getUser('no'), (e) => e.code === 'invalid-device');

  profile = await store.claim(DEVICE, 'aurora-ring');
  assert.deepEqual(profile.ownedItemIds, ['aurora-ring']);

  profile = await store.equip(DEVICE, { itemId: 'aurora-ring' });
  assert.equal(profile.equipped['avatar-frame'], 'aurora-ring');
  assert.equal(profile.equippedItems['avatar-frame'].id, 'aurora-ring');

  await assert.rejects(
    () => store.equip(DEVICE, { itemId: 'aurora-ring', type: 'banner' }),
    (e) => e.code === 'invalid-type'
  );

  profile = await store.setDisplayName(DEVICE, '  Storey <Fan>  ');
  assert.equal(profile.displayName, 'Storey Fan');

  // A fresh instance over the same file sees the same ownership.
  const reopened = new LocalHushStoreStore({ dataDir: dir, log: { warn() {} } });
  await reopened.init();
  const again = await reopened.getUser(DEVICE);
  assert.deepEqual(again.ownedItemIds, ['aurora-ring']);
  assert.equal(again.equipped['avatar-frame'], 'aurora-ring');
  assert.equal(again.displayName, 'Storey Fan');

  const cleared = await reopened.equip(DEVICE, { type: 'avatar-frame', itemId: '' });
  assert.deepEqual(cleared.equipped, {});
  assert.deepEqual(cleared.ownedItemIds, ['aurora-ring'], 'clearing keeps ownership');
});

/* ---------------- Supabase store (mock client) ---------------- */

class MockQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.filters = [];
    this.upsertValue = undefined;
    this.single = false;
  }

  select() { return this; }
  limit() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  upsert(value) { this.upsertValue = value; return this; }
  maybeSingle() { this.single = true; return this; }

  rows() {
    return (this.client.tables[this.table] || []).filter((row) => this.filters.every((f) => f(row)));
  }

  execute() {
    if (this.client.missing) {
      return { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } };
    }
    if (this.upsertValue !== undefined) {
      const values = Array.isArray(this.upsertValue) ? this.upsertValue : [this.upsertValue];
      const table = this.client.tables[this.table];
      const keyOf = (row) => {
        if (this.table === 'hush_store_items') return row.id;
        if (this.table === 'hush_store_claims') return `${row.device_id}|${row.item_id}`;
        return row.device_id;
      };
      for (const value of values) {
        const key = keyOf(value);
        const index = table.findIndex((row) => keyOf(row) === key);
        if (index >= 0) table[index] = { ...table[index], ...value };
        else table.push({ ...value });
      }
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

function mockClient(missing = false) {
  return {
    missing,
    tables: { hush_store_items: [], hush_store_claims: [], hush_store_profiles: [] },
    from(table) { return new MockQuery(this, table); }
  };
}

test('v15.8 Supabase store seeds the catalog and persists claims/equips/profile', async () => {
  const client = mockClient();
  const store = new SupabaseHushStoreStore({ client, log: { warn() {} } });
  await store.init();
  assert.equal(store.backend, 'supabase');
  assert.equal(client.tables.hush_store_items.length, 37, 'catalog seeded into Supabase');

  const catalog = await store.getCatalog();
  assert.equal(catalog.length, 37);
  assert.ok(catalog.filter((i) => i.type !== 'badge').every((i) => i.price === 'free'));
  assert.ok(catalog.filter((i) => i.type === 'badge').every((i) => i.price === 'coins'));

  await store.claim(DEVICE, 'midnight-sky');
  let profile = await store.equip(DEVICE, { itemId: 'midnight-sky' });
  assert.equal(profile.equipped.banner, 'midnight-sky');
  profile = await store.setDisplayName(DEVICE, 'Cloud Nine');
  assert.equal(profile.displayName, 'Cloud Nine');
  assert.equal(client.tables.hush_store_profiles.length, 1);
  assert.equal(client.tables.hush_store_claims.length, 1);
});

test('v15.8 missing Supabase schema falls back to the local store file', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-store-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const store = await createHushStoreStore({
    dataDir: dir,
    env: {},
    client: mockClient(true),
    log: { warn: (msg) => warnings.push(String(msg)) }
  });
  assert.equal(store.backend, 'local');
  assert.ok(warnings.some((w) => w.includes('Hush Store')), 'warns about the fallback');
  const profile = await store.claim(DEVICE, 'violet-name');
  assert.deepEqual(profile.ownedItemIds, ['violet-name']);
});

/* ---------------- HTTP API + pages ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-store-http-'));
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

test('v15.8 HTTP store API: catalog, claim, equip guards, profile name', async (t) => {
  const url = await makeServer(t);
  const post = (suffix, body) => fetch(`${url}/api/store/${DEVICE}${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const catalogRes = await fetch(`${url}/api/store/catalog`);
  assert.equal(catalogRes.status, 200);
  const catalog = await catalogRes.json();
  assert.equal(catalog.ok, true);
  assert.equal(catalog.free, true);
  assert.equal(catalog.items.length, 37);

  // Equip before claiming is refused with a typed 403.
  const equipEarly = await post('/equip', { itemId: 'aurora-ring' });
  assert.equal(equipEarly.status, 403);
  assert.equal((await equipEarly.json()).error, 'not-owned');

  const claimRes = await post('/claim', { itemId: 'aurora-ring' });
  assert.equal(claimRes.status, 201);
  const claimed = await claimRes.json();
  assert.deepEqual(claimed.profile.ownedItemIds, ['aurora-ring']);
  assert.equal(typeof claimed.profile.pictureUrl, 'string');

  const equipRes = await post('/equip', { itemId: 'aurora-ring' });
  assert.equal(equipRes.status, 200);
  assert.equal((await equipRes.json()).profile.equipped['avatar-frame'], 'aurora-ring');

  const badItem = await post('/claim', { itemId: 'no-such-item' });
  assert.equal(badItem.status, 404);

  const nameRes = await post('/profile', { displayName: 'Storey' });
  assert.equal(nameRes.status, 200);
  assert.equal((await nameRes.json()).profile.displayName, 'Storey');

  const userRes = await fetch(`${url}/api/store/${DEVICE}`);
  assert.equal(userRes.status, 200);
  const user = await userRes.json();
  assert.equal(user.profile.displayName, 'Storey');
  assert.equal(user.profile.equippedItems['avatar-frame'].id, 'aurora-ring');

  const badDevice = await fetch(`${url}/api/store/no`);
  assert.equal(badDevice.status, 400);
});

test('v15.8 pages and header links ship the store wiring', async (t) => {
  const url = await makeServer(t);

  const storePage = await (await fetch(`${url}/store`)).text();
  assert.match(storePage, /id="store-grid"/);
  assert.match(storePage, /\/css\/store\.css/);
  assert.match(storePage, /\/js\/store\.js/);
  assert.match(storePage, /data-filter="avatar-frame"/);
  assert.match(storePage, /data-filter="sound-pack"/);

  const profilePage = await (await fetch(`${url}/u/${DEVICE}`)).text();
  assert.match(profilePage, /id="profile-items"/);
  assert.match(profilePage, /\/js\/profile-page\.js/);

  for (const rel of ['public/index.html', 'public/room.html', 'public/server.html']) {
    const html = await read(rel);
    assert.match(html, /href="\/store"/, `${rel} links to the store`);
  }
  for (const rel of ['public/room.html', 'public/server.html']) {
    const html = await read(rel);
    assert.match(html, /\/css\/store\.css/, `${rel} loads store cosmetics css`);
    assert.match(html, /\/js\/store-applied\.js/, `${rel} loads store cosmetics js`);
  }

  const roomJs = await read('public/js/room.js');
  assert.match(roomJs, /classList\.toggle\('is-self', participant\.id === state\.selfId\)/, 'room people rows mark self');
  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /classList\.toggle\('is-self', isSelf\)/, 'server member rows mark self');
});

/* ---------------- Migration + version ---------------- */

test('v15.8 migration creates store tables with RLS and no public policies', async () => {
  const sql = await read('supabase/migrations/20261213000000_hush_store.sql');
  for (const table of ['hush_store_items', 'hush_store_claims', 'hush_store_profiles']) {
    assert.match(sql, new RegExp(`create table if not exists public\\.${table}`), `${table} created`);
    assert.match(sql, new RegExp(`alter table public\\.${table} enable row level security`), `${table} RLS on`);
  }
  assert.doesNotMatch(sql, /create policy/i, 'no permissive policies (secret key only)');
});

test('v15.8 version pins roll forward to 15.27.0 in package, constants, changelog, libraries log and desktop config', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.27.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.27\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.27.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.27\.0:/, 'v15.14.1 entry on top');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.ok(changelog.entries.some((e) => /^v15\.8:/.test(e.titleEn)), 'v15.8 entry retained below');
  assert.ok(changelog.entries.some((e) => /^v15\.7:/.test(e.titleEn)), 'v15.7 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0');
  // v15.11 put the responsive entry on top; designer/store remain below.
  assert.ok(libs.entries.some((e) => e.library === 'designer'), 'designer entry retained below the newest entry');
  assert.ok(libs.entries.some((e) => e.library === 'store'), 'store entry retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.27\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.27.0');
});
