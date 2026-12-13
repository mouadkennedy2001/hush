import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createAdminClient } from '@supabase/server/core';
import {
  STORE_CATALOG,
  STORE_TYPES,
  isStoreItemId,
  isStoreType,
  normalizeStoreCatalogItem,
  sortedStoreCatalog
} from './store-catalog.js';

// Hush Store persistence (v15.8).
//
// Preferred backend: Supabase tables `hush_store_items`,
// `hush_store_claims`, and `hush_store_profiles` (see
// supabase/migrations/20261213000000_hush_store.sql). The server uses the
// secret key, so RLS can stay enabled with no public policies.
//
// Fallback backend: `data/hush-store.json`, with exactly the same shape.
// This mirrors the server-storage fallback: when Supabase keys are absent
// or its schema has not been applied yet, Hush warns and keeps the store
// working locally instead of losing it or failing to start.

const DEVICE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const ITEMS_TABLE = 'hush_store_items';
const CLAIMS_TABLE = 'hush_store_claims';
const PROFILES_TABLE = 'hush_store_profiles';

function storeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function cleanStoreDeviceId(value) {
  const id = String(value ?? '').trim();
  return DEVICE_ID_RE.test(id) ? id : '';
}

export function cleanStoreDisplayName(value) {
  return String(value ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

function requireDeviceId(value) {
  const deviceId = cleanStoreDeviceId(value);
  if (!deviceId) throw storeError('invalid-device', 'A valid device id is required.');
  return deviceId;
}

function sanitizeEquipped(equipped, catalogById, ownedIds) {
  const source = equipped && typeof equipped === 'object' && !Array.isArray(equipped) ? equipped : {};
  const clean = {};
  for (const { id: type } of STORE_TYPES) {
    const itemId = String(source[type] || '');
    const item = catalogById.get(itemId);
    if (item && item.type === type && ownedIds.has(itemId)) clean[type] = itemId;
  }
  return clean;
}

function profileShape({ deviceId, displayName = '', catalog, ownedIds = new Set(), equipped = {} }) {
  const catalogById = new Map(catalog.map((item) => [item.id, item]));
  const cleanEquipped = sanitizeEquipped(equipped, catalogById, ownedIds);
  const ownedItems = [...ownedIds].map((id) => catalogById.get(id)).filter(Boolean);
  ownedItems.sort((a, b) => (a.sortOrder - b.sortOrder) || a.id.localeCompare(b.id));
  const equippedItems = {};
  for (const { id: type } of STORE_TYPES) {
    if (cleanEquipped[type]) equippedItems[type] = catalogById.get(cleanEquipped[type]);
  }
  return {
    deviceId,
    displayName: cleanStoreDisplayName(displayName),
    ownedItemIds: ownedItems.map((item) => item.id),
    ownedItems,
    equipped: cleanEquipped,
    equippedItems
  };
}

function catalogItemOrThrow(catalogById, itemId) {
  const item = catalogById.get(String(itemId || ''));
  if (!item) throw storeError('invalid-item', 'That store item does not exist.');
  return item;
}

function validateEquipInput(catalogById, ownedIds, { itemId = '', type = '' } = {}) {
  const wantedType = String(type || '');
  const wantedItemId = String(itemId || '');
  if (wantedType && !isStoreType(wantedType)) throw storeError('invalid-type', 'That store type does not exist.');
  if (!wantedItemId) {
    if (!wantedType) throw storeError('invalid-type', 'Choose a store item or a type to clear.');
    return { type: wantedType, item: null };
  }
  const item = catalogItemOrThrow(catalogById, wantedItemId);
  if (wantedType && wantedType !== item.type) throw storeError('invalid-type', 'That item belongs to a different store type.');
  if (!ownedIds.has(item.id)) throw storeError('not-owned', 'Claim this free item before equipping it.');
  return { type: item.type, item };
}

function emptyLocalState() {
  return {
    version: 1,
    catalog: structuredClone(STORE_CATALOG),
    claims: {},
    profiles: {}
  };
}

function normalizeLocalState(raw) {
  const state = emptyLocalState();
  if (!raw || typeof raw !== 'object') return state;

  if (Array.isArray(raw.catalog) && raw.catalog.length) {
    const byId = new Map();
    for (const row of raw.catalog) {
      const item = normalizeStoreCatalogItem(row);
      if (item) byId.set(item.id, item);
    }
    // Keep locally saved/custom catalog rows, and add any new seed items.
    for (const item of STORE_CATALOG) if (!byId.has(item.id)) byId.set(item.id, structuredClone(item));
    state.catalog = sortedStoreCatalog([...byId.values()]);
  }

  if (raw.claims && typeof raw.claims === 'object') {
    for (const [deviceId, ids] of Object.entries(raw.claims)) {
      if (!cleanStoreDeviceId(deviceId) || !Array.isArray(ids)) continue;
      state.claims[deviceId] = [...new Set(ids.map(String).filter(isStoreItemId))];
    }
  }

  if (raw.profiles && typeof raw.profiles === 'object') {
    for (const [deviceId, profile] of Object.entries(raw.profiles)) {
      if (!cleanStoreDeviceId(deviceId) || !profile || typeof profile !== 'object') continue;
      state.profiles[deviceId] = {
        deviceId,
        displayName: cleanStoreDisplayName(profile.displayName ?? profile.display_name),
        equipped: profile.equipped && typeof profile.equipped === 'object' ? profile.equipped : {},
        updatedAt: Number.isFinite(Number(profile.updatedAt)) ? Number(profile.updatedAt) : Date.now()
      };
    }
  }
  return state;
}

export class LocalHushStoreStore {
  constructor({ dataDir, filePath, log = console } = {}) {
    if (!dataDir && !filePath) throw new Error('LocalHushStoreStore requires dataDir or filePath');
    this.filePath = filePath || path.join(dataDir, 'hush-store.json');
    this.log = log;
    this.state = emptyLocalState();
    this.writeQueue = Promise.resolve();
    this.backend = 'local';
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      this.state = normalizeLocalState(raw);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log.warn?.(`Hush Store local file could not be read (${this.filePath}); starting from the seed catalog.`);
      }
      this.state = emptyLocalState();
      await this.#persist();
    }
    return this;
  }

  catalog() {
    return sortedStoreCatalog(this.state.catalog.map((item) => structuredClone(item)));
  }

  async getCatalog() {
    return this.catalog();
  }

  #profile(deviceId) {
    if (!this.state.profiles[deviceId]) {
      this.state.profiles[deviceId] = { deviceId, displayName: '', equipped: {}, updatedAt: Date.now() };
    }
    return this.state.profiles[deviceId];
  }

  #shape(deviceId) {
    const profile = this.state.profiles[deviceId] || { displayName: '', equipped: {} };
    return profileShape({
      deviceId,
      displayName: profile.displayName,
      catalog: this.catalog(),
      ownedIds: new Set(this.state.claims[deviceId] || []),
      equipped: profile.equipped
    });
  }

  async getUser(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    return this.#shape(deviceId);
  }

  async claim(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = this.catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    const owned = new Set(this.state.claims[deviceId] || []);
    owned.add(item.id);
    this.state.claims[deviceId] = [...owned];
    this.#profile(deviceId).updatedAt = Date.now();
    await this.#persist();
    return this.#shape(deviceId);
  }

  async equip(deviceIdValue, input = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = this.catalog();
    const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
    const owned = new Set(this.state.claims[deviceId] || []);
    const { type, item } = validateEquipInput(catalogById, owned, input);
    const profile = this.#profile(deviceId);
    if (item) profile.equipped[type] = item.id;
    else delete profile.equipped[type];
    profile.updatedAt = Date.now();
    await this.#persist();
    return this.#shape(deviceId);
  }

  async setDisplayName(deviceIdValue, displayNameValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const profile = this.#profile(deviceId);
    profile.displayName = cleanStoreDisplayName(displayNameValue);
    profile.updatedAt = Date.now();
    await this.#persist();
    return this.#shape(deviceId);
  }

  #persist() {
    const snapshot = structuredClone(this.state);
    this.writeQueue = this.writeQueue.then(async () => {
      const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await fs.rename(temporaryPath, this.filePath);
    });
    return this.writeQueue;
  }
}

function throwSupabaseError(operation, error) {
  if (!error) return;
  if (error.code === 'PGRST205') {
    throw new Error(
      `Supabase schema is not installed or its schema cache is stale. Apply supabase/migrations/20261213000000_hush_store.sql in the Supabase SQL Editor, then restart Hush. Original error: ${error.message}`,
      { cause: error }
    );
  }
  throw new Error(`Supabase ${operation} failed: ${error.message}`, { cause: error });
}

function catalogRow(item) {
  return {
    id: item.id,
    type: item.type,
    name_en: item.nameEn,
    name_ar: item.nameAr,
    description_en: item.descriptionEn,
    description_ar: item.descriptionAr,
    price: 'free',
    payload: structuredClone(item.payload),
    sort_order: item.sortOrder,
    active: true
  };
}

export class SupabaseHushStoreStore {
  constructor({ client, log = console } = {}) {
    if (!client) throw new Error('SupabaseHushStoreStore requires an admin client');
    this.client = client;
    this.log = log;
    this.backend = 'supabase';
    this.catalogCache = null;
  }

  async init() {
    for (const [table, column] of [
      [ITEMS_TABLE, 'id'],
      [CLAIMS_TABLE, 'device_id'],
      [PROFILES_TABLE, 'device_id']
    ]) {
      const { error } = await this.client.from(table).select(column).limit(1);
      throwSupabaseError(`schema check (${table})`, error);
    }
    const catalog = await this.#fetchCatalog();
    if (!catalog.length) {
      const { error } = await this.client.from(ITEMS_TABLE).upsert(STORE_CATALOG.map(catalogRow));
      throwSupabaseError('seed store catalog', error);
      this.catalogCache = sortedStoreCatalog(structuredClone(STORE_CATALOG));
    } else {
      this.catalogCache = catalog;
    }
    return this;
  }

  async #fetchCatalog() {
    const { data, error } = await this.client.from(ITEMS_TABLE).select('*').eq('active', true);
    throwSupabaseError('load store catalog', error);
    return sortedStoreCatalog((data || []).map(normalizeStoreCatalogItem).filter(Boolean));
  }

  async #catalog() {
    if (!this.catalogCache) this.catalogCache = await this.#fetchCatalog();
    if (!this.catalogCache.length) this.catalogCache = sortedStoreCatalog(structuredClone(STORE_CATALOG));
    return this.catalogCache;
  }

  async getCatalog() {
    return structuredClone(await this.#catalog());
  }

  async #profileRow(deviceId) {
    const { data, error } = await this.client
      .from(PROFILES_TABLE)
      .select('*')
      .eq('device_id', deviceId)
      .maybeSingle();
    throwSupabaseError('load store profile', error);
    return data || null;
  }

  async #ownedIds(deviceId) {
    const { data, error } = await this.client
      .from(CLAIMS_TABLE)
      .select('item_id')
      .eq('device_id', deviceId);
    throwSupabaseError('load store claims', error);
    return new Set((data || []).map((row) => String(row.item_id || '')).filter(isStoreItemId));
  }

  async getUser(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const ownedIds = await this.#ownedIds(deviceId);
    const profile = await this.#profileRow(deviceId);
    return profileShape({
      deviceId,
      displayName: profile?.display_name || '',
      catalog,
      ownedIds,
      equipped: profile?.equipped || {}
    });
  }

  async claim(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    const { error } = await this.client.from(CLAIMS_TABLE).upsert({ device_id: deviceId, item_id: item.id });
    throwSupabaseError('claim store item', error);
    return this.getUser(deviceId);
  }

  async equip(deviceIdValue, input = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
    const ownedIds = await this.#ownedIds(deviceId);
    const { type, item } = validateEquipInput(catalogById, ownedIds, input);
    const existing = await this.#profileRow(deviceId);
    const equipped = sanitizeEquipped(existing?.equipped || {}, catalogById, ownedIds);
    if (item) equipped[type] = item.id;
    else delete equipped[type];
    const { error } = await this.client.from(PROFILES_TABLE).upsert({
      device_id: deviceId,
      display_name: existing?.display_name || '',
      equipped
    });
    throwSupabaseError('equip store item', error);
    return this.getUser(deviceId);
  }

  async setDisplayName(deviceIdValue, displayNameValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const existing = await this.#profileRow(deviceId);
    const { error } = await this.client.from(PROFILES_TABLE).upsert({
      device_id: deviceId,
      display_name: cleanStoreDisplayName(displayNameValue),
      equipped: existing?.equipped && typeof existing.equipped === 'object' ? existing.equipped : {}
    });
    throwSupabaseError('save store profile', error);
    return this.getUser(deviceId);
  }
}

export async function createHushStoreStore({ dataDir, env = process.env, client, log = console } = {}) {
  const url = env?.SUPABASE_URL?.trim();
  const secretKey = env?.SUPABASE_SECRET_KEY?.trim();

  if (!client && !url && !secretKey) {
    return new LocalHushStoreStore({ dataDir, log }).init();
  }
  if (!client && (!url || !secretKey)) {
    throw new Error('Supabase requires both SUPABASE_URL and SUPABASE_SECRET_KEY');
  }

  const store = new SupabaseHushStoreStore({ client: client ?? createAdminClient(), log });
  try {
    await store.init();
  } catch (error) {
    if (error?.cause?.code !== 'PGRST205') throw error;
    log.warn?.(
      'Supabase Hush Store is not enabled because its schema is missing. ' +
      'Hush will continue with the local store file. Apply ' +
      'supabase/migrations/20261213000000_hush_store.sql in the Supabase SQL Editor, ' +
      'then restart Hush to enable cloud store storage.'
    );
    return new LocalHushStoreStore({ dataDir, log }).init();
  }
  return store;
}
