import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createAdminClient } from '@supabase/server/core';
import {
  STORE_CATALOG,
  STORE_TYPES,
  badgeSellPrice,
  getRetiredBadgeItem,
  buildDesignerItem,
  isStoreItemId,
  isStoreType,
  normalizeStoreCatalogItem,
  sortedStoreCatalog
} from './store-catalog.js';

// Hush Store persistence (v15.8).
//
// Preferred backend: Supabase tables `hush_store_items`,
// `hush_store_claims`, `hush_store_profiles`, `hush_store_wallets`,
// `hush_store_coin_events`, and (v15.21) `hush_store_sold_badges` (see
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
const WALLETS_TABLE = 'hush_store_wallets';
const COIN_EVENTS_TABLE = 'hush_store_coin_events';
// v15.21: permanent record of badges sold back to the store — once a
// device sells a badge, that badge can never be claimed by it again.
const SOLD_BADGES_TABLE = 'hush_store_sold_badges';

/* ---------------- Hush Coins (v15.9) ---------------- */

// One-off achievement grants (coins), each at most once per device.
// v15.10 expands the set: buying, selling, refunding, equipping and
// collector/seller milestones all earn their own one-time bonus.
export const COIN_ACHIEVEMENTS = Object.freeze({
  'first-profile': 1,
  'first-claim': 1,
  'first-publish': 2,
  'first-purchase': 1,
  'first-sale': 2,
  'first-refund': 1,
  'first-equip': 1,
  'collector-5': 2,
  'seller-5': 3,
  // v15.21 badge milestones.
  'first-badge': 1,
  'first-badge-sell': 2
});

// v15.10: a designer earns 80% of every coin sale (rounded down, at
// least 1 coin so even a 1-coin design pays its designer). The rest
// is not credited to anyone — coins are minted by ads/achievements.
export const DESIGNER_COMMISSION_PERCENT = 80;
export function designerCommission(priceCoins) {
  const price = Math.max(0, Math.trunc(Number(priceCoins) || 0));
  if (price <= 0) return 0;
  return Math.min(price, Math.max(1, Math.floor(price * DESIGNER_COMMISSION_PERCENT / 100)));
}

export function adDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/** Deterministic daily ad allowance per device: 1 or 2 coins per day. */
export function dailyAdLimit(deviceId, day = adDayKey()) {
  const seed = `${deviceId}|${day}`;
  let hash = 5381;
  for (let i = 0; i < seed.length; i += 1) hash = ((hash * 33) ^ seed.charCodeAt(i)) >>> 0;
  return 1 + (hash % 2);
}

function walletShape(wallet, deviceId) {
  const today = adDayKey();
  const limit = dailyAdLimit(deviceId, today);
  const claimedToday = wallet && wallet.adDay === today ? Math.max(0, Math.trunc(wallet.adCount || 0)) : 0;
  return {
    deviceId,
    balance: Math.max(0, Math.trunc(wallet?.balance || 0)),
    adLimitToday: limit,
    adClaimedToday: claimedToday,
    adRemainingToday: Math.max(0, limit - claimedToday),
    achievements: [...(wallet?.achievements || [])],
    today
  };
}

function emptyWallet(deviceId) {
  return { deviceId, balance: 0, adDay: '', adCount: 0, achievements: [], updatedAt: Date.now() };
}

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

function profileShape({ deviceId, displayName = '', catalog, ownedIds = new Set(), equipped = {}, soldBadgeIds = [] }) {
  const catalogById = new Map(catalog.map((item) => [item.id, item]));
  const cleanEquipped = sanitizeEquipped(equipped, catalogById, ownedIds);
  const ownedItems = [...ownedIds].map((id) => catalogById.get(id)).filter(Boolean);
  ownedItems.sort((a, b) => (a.sortOrder - b.sortOrder) || a.id.localeCompare(b.id));
  const equippedItems = {};
  for (const { id: type } of STORE_TYPES) {
    if (cleanEquipped[type]) equippedItems[type] = catalogById.get(cleanEquipped[type]);
  }
  // v15.21: badges this device already sold back (permanently unbuyable).
  const cleanSoldBadgeIds = [...new Set([...soldBadgeIds].map(String))]
    .filter((id) => catalogById.get(id)?.type === 'badge');
  return {
    deviceId,
    displayName: cleanStoreDisplayName(displayName),
    ownedItemIds: ownedItems.map((item) => item.id),
    ownedItems,
    equipped: cleanEquipped,
    equippedItems,
    soldBadgeIds: cleanSoldBadgeIds
  };
}

/**
 * v15.21: coins actually paid for the still-open purchase of one item —
 * the latest `purchase` ledger event that no later `refund`/`badge-sell`
 * has closed. Returns 0 when there is no open purchase.
 */
export function latestOpenPurchaseCoins(events, itemId) {
  let paidCoins = 0;
  for (const event of events || []) {
    if (!event || event.refId !== itemId) continue;
    if (event.reason === 'purchase' && event.delta < 0) {
      paidCoins = Math.abs(Math.trunc(Number(event.delta) || 0));
    } else if (event.reason === 'refund' || event.reason === 'badge-sell') {
      paidCoins = 0;
    }
  }
  return paidCoins;
}

function catalogItemOrThrow(catalogById, itemId) {
  const item = catalogById.get(String(itemId || ''));
  if (!item) throw storeError('invalid-item', 'That store item does not exist.');
  return item;
}

// v15.27: sell-back lookup — catalog first; a retired badge (badge-rainbow)
// is no longer listed or buyable, but an owner may still sell it back
// exactly once at 50% of the price actually paid.
function sellableBadgeOrThrow(catalogById, itemId) {
  try {
    return catalogItemOrThrow(catalogById, itemId);
  } catch (error) {
    const retired = getRetiredBadgeItem(itemId);
    if (retired && error?.code === 'invalid-item') return retired;
    throw error;
  }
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
    profiles: {},
    wallets: {},
    coinEvents: [],
    soldBadges: {}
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

  // v15.21: permanent sold-badge records (never pruned with the ledger).
  if (raw.soldBadges && typeof raw.soldBadges === 'object') {
    for (const [deviceId, ids] of Object.entries(raw.soldBadges)) {
      if (!cleanStoreDeviceId(deviceId) || !Array.isArray(ids)) continue;
      state.soldBadges[deviceId] = [...new Set(ids.map(String).filter(isStoreItemId))];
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

  if (raw.wallets && typeof raw.wallets === 'object') {
    for (const [deviceId, wallet] of Object.entries(raw.wallets)) {
      if (!cleanStoreDeviceId(deviceId) || !wallet || typeof wallet !== 'object') continue;
      state.wallets[deviceId] = {
        deviceId,
        balance: Math.max(0, Math.trunc(Number(wallet.balance) || 0)),
        adDay: String(wallet.adDay || ''),
        adCount: Math.max(0, Math.trunc(Number(wallet.adCount) || 0)),
        achievements: Array.isArray(wallet.achievements)
          ? [...new Set(wallet.achievements.map(String).filter((key) => key in COIN_ACHIEVEMENTS))]
          : [],
        updatedAt: Number.isFinite(Number(wallet.updatedAt)) ? Number(wallet.updatedAt) : Date.now()
      };
    }
  }

  if (Array.isArray(raw.coinEvents)) {
    state.coinEvents = raw.coinEvents
      .filter((event) => event && typeof event === 'object' && cleanStoreDeviceId(event.deviceId))
      .slice(-500)
      .map((event) => ({
        deviceId: event.deviceId,
        delta: Math.trunc(Number(event.delta) || 0),
        reason: String(event.reason || '').slice(0, 48),
        refId: String(event.refId || '').slice(0, 64),
        balanceAfter: Math.max(0, Math.trunc(Number(event.balanceAfter) || 0)),
        at: Number.isFinite(Number(event.at)) ? Number(event.at) : Date.now()
      }));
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
        // v15.23 review: quarantine the unreadable file instead of
        // overwriting it with the seed state on the next persist — the
        // corrupt copy may still be recoverable by hand.
        const quarantine = `${this.filePath}.corrupt-${Date.now()}`;
        try { await fs.rename(this.filePath, quarantine); } catch { /* best effort */ }
        this.log.warn?.(`Hush Store local file could not be read (${this.filePath}); quarantined to ${quarantine}; starting from the seed catalog.`);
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
      equipped: profile.equipped,
      soldBadgeIds: this.state.soldBadges[deviceId] || []
    });
  }

  async getUser(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    return this.#shape(deviceId);
  }

  #wallet(deviceId) {
    if (!this.state.wallets[deviceId]) this.state.wallets[deviceId] = emptyWallet(deviceId);
    return this.state.wallets[deviceId];
  }

  #logCoinEvent(deviceId, delta, reason, refId = '') {
    const wallet = this.#wallet(deviceId);
    this.state.coinEvents.push({
      deviceId,
      delta,
      reason: String(reason || '').slice(0, 48),
      refId: String(refId || '').slice(0, 64),
      balanceAfter: wallet.balance,
      at: Date.now()
    });
    // v15.23 review: never prune recent money-moving events (purchases /
    // refunds / badge sales) — refund verification and dispute history
    // read them back. Only old, non-critical events are dropped.
    if (this.state.coinEvents.length > 4000) {
      const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
      const moneyReasons = new Set(['purchase', 'refund', 'badge-sell']);
      const events = this.state.coinEvents;
      this.state.coinEvents = events.filter((event, index) =>
        index >= events.length - 1000 || (moneyReasons.has(event.reason) && Number(event.at) >= cutoff));
    }
  }

  #grantAchievementSync(deviceId, key) {
    if (!(key in COIN_ACHIEVEMENTS)) throw storeError('invalid-achievement', 'Unknown achievement.');
    const wallet = this.#wallet(deviceId);
    if (wallet.achievements.includes(key)) return { granted: false, amount: 0, wallet: walletShape(wallet, deviceId) };
    const amount = COIN_ACHIEVEMENTS[key];
    wallet.achievements.push(key);
    wallet.balance += amount;
    wallet.updatedAt = Date.now();
    this.#logCoinEvent(deviceId, amount, `achievement:${key}`, key);
    return { granted: true, amount, wallet: walletShape(wallet, deviceId) };
  }

  async getWallet(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    return walletShape(this.#wallet(deviceId), deviceId);
  }

  async claimAdReward(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const wallet = this.#wallet(deviceId);
    const today = adDayKey();
    if (wallet.adDay !== today) { wallet.adDay = today; wallet.adCount = 0; }
    const limit = dailyAdLimit(deviceId, today);
    if (wallet.adCount >= limit) throw storeError('ad-limit', 'You already earned today’s ad coins. Come back tomorrow.');
    wallet.adCount += 1;
    wallet.balance += 1;
    wallet.updatedAt = Date.now();
    this.#logCoinEvent(deviceId, 1, 'ad', today);
    await this.#persist();
    return walletShape(wallet, deviceId);
  }

  async grantAchievement(deviceIdValue, keyValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const result = this.#grantAchievementSync(deviceId, String(keyValue || ''));
    await this.#persist();
    return result;
  }

  async publish(deviceIdValue, input = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const item = buildDesignerItem(input, deviceId);
    const index = this.state.catalog.findIndex((entry) => entry.id === item.id);
    if (index >= 0) {
      const existing = this.state.catalog[index];
      if (existing.designerDeviceId !== deviceId) {
        throw storeError('item-exists', 'That design id is already taken by another designer.');
      }
      this.state.catalog[index] = { ...structuredClone(item), salesCount: existing.salesCount || 0 };
    } else {
      this.state.catalog.push(structuredClone(item));
      this.state.catalog = sortedStoreCatalog(this.state.catalog);
    }
    // The designer owns their creation right away (free of charge).
    const owned = new Set(this.state.claims[deviceId] || []);
    owned.add(item.id);
    this.state.claims[deviceId] = [...owned];
    this.#profile(deviceId).updatedAt = Date.now();
    this.#grantAchievementSync(deviceId, 'first-publish');
    await this.#persist();
    return {
      item: structuredClone(this.state.catalog.find((entry) => entry.id === item.id)),
      profile: this.#shape(deviceId),
      wallet: await this.getWallet(deviceId)
    };
  }

  async claim(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = this.catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    // v15.21: a badge sold back to the store is gone for this device forever.
    if (item.type === 'badge' && (this.state.soldBadges[deviceId] || []).includes(item.id)) {
      throw storeError('badge-sold', 'This badge was sold back to the store and can never be bought again.');
    }
    const owned = new Set(this.state.claims[deviceId] || []);
    if (!owned.has(item.id) && item.price === 'coins' && item.priceCoins > 0) {
      const wallet = this.#wallet(deviceId);
      if (wallet.balance < item.priceCoins) {
        throw storeError('insufficient-coins', 'Not enough Hush Coins for this design yet. Watch an ad or earn achievement coins.');
      }
      wallet.balance -= item.priceCoins;
      wallet.updatedAt = Date.now();
      this.#logCoinEvent(deviceId, -item.priceCoins, 'purchase', item.id);
      const stored = this.state.catalog.find((entry) => entry.id === item.id);
      if (stored) stored.salesCount = (stored.salesCount || 0) + 1;
      // v15.10: paying a designer earns them a commission (80%, min 1)
      // plus one-time sale achievements. The designer buying their own
      // design never pays or earns.
      if (item.designerDeviceId && item.designerDeviceId !== deviceId) {
        const commission = designerCommission(item.priceCoins);
        if (commission > 0) {
          const designerWallet = this.#wallet(item.designerDeviceId);
          designerWallet.balance += commission;
          designerWallet.updatedAt = Date.now();
          this.#logCoinEvent(item.designerDeviceId, commission, 'sale-commission', item.id);
        }
        this.#grantAchievementSync(item.designerDeviceId, 'first-sale');
        if ((stored?.salesCount || 0) >= 5) this.#grantAchievementSync(item.designerDeviceId, 'seller-5');
      }
      this.#grantAchievementSync(deviceId, 'first-purchase');
    }
    const wasOwned = owned.has(item.id);
    owned.add(item.id);
    this.state.claims[deviceId] = [...owned];
    if (!wasOwned && item.type === 'badge') this.#grantAchievementSync(deviceId, 'first-badge');
    if (owned.size >= 5) this.#grantAchievementSync(deviceId, 'collector-5');
    this.#profile(deviceId).updatedAt = Date.now();
    await this.#persist();
    return this.#shape(deviceId);
  }

  // v15.10: refund a coin purchase — ownership is removed, the buyer is
  // repaid in full, the designer is clawed back their commission, and
  // the sale counter goes back down. One refund per purchase event.
  async refund(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = this.catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    const owned = new Set(this.state.claims[deviceId] || []);
    if (!owned.has(item.id)) throw storeError('not-owned', 'You do not own this item.');
    if (item.price !== 'coins' || item.priceCoins <= 0) {
      throw storeError('not-purchased', 'Only coin purchases can be refunded.');
    }
    // Repay what was actually paid (the latest purchase ledger event),
    // never the item's current catalog price — a designer raising the
    // price after a sale must not mint coins through refunds. A later
    // re-purchase (after an earlier refund) is refundable again.
    let paidCoins = 0;
    let lastPurchaseIndex = -1;
    let lastRefundIndex = -1;
    this.state.coinEvents.forEach((event, index) => {
      if (event.deviceId !== deviceId || event.refId !== item.id) return;
      if (event.reason === 'purchase' && event.delta < 0) {
        lastPurchaseIndex = index;
        paidCoins = Math.abs(Math.trunc(Number(event.delta) || 0));
      }
      if (event.reason === 'refund') lastRefundIndex = index;
    });
    if (lastPurchaseIndex < 0 || lastPurchaseIndex < lastRefundIndex || paidCoins <= 0) {
      throw storeError('not-purchased', 'This purchase cannot be refunded.');
    }
    owned.delete(item.id);
    this.state.claims[deviceId] = [...owned];
    const profile = this.#profile(deviceId);
    for (const [type, equippedId] of Object.entries(profile.equipped || {})) {
      if (equippedId === item.id) delete profile.equipped[type];
    }
    profile.updatedAt = Date.now();
    const stored = this.state.catalog.find((entry) => entry.id === item.id);
    if (stored) stored.salesCount = Math.max(0, (stored.salesCount || 0) - 1);
    const wallet = this.#wallet(deviceId);
    wallet.balance += paidCoins;
    wallet.updatedAt = Date.now();
    this.#logCoinEvent(deviceId, paidCoins, 'refund', item.id);
    let commissionClawed = 0;
    if (item.designerDeviceId && item.designerDeviceId !== deviceId) {
      const commission = designerCommission(paidCoins);
      const designerWallet = this.#wallet(item.designerDeviceId);
      commissionClawed = Math.min(commission, Math.max(0, designerWallet.balance));
      if (commissionClawed > 0) {
        designerWallet.balance -= commissionClawed;
        designerWallet.updatedAt = Date.now();
        this.#logCoinEvent(item.designerDeviceId, -commissionClawed, 'commission-clawback', item.id);
      }
    }
    this.#grantAchievementSync(deviceId, 'first-refund');
    await this.#persist();
    return {
      profile: this.#shape(deviceId),
      wallet: walletShape(wallet, deviceId),
      refundedCoins: paidCoins,
      commissionClawed
    };
  }

  // v15.21: sell a badge back to the store — exactly once per badge per
  // device. The payout is 50% of the price actually paid (ledger-based,
  // like refunds), ownership + equip are removed, and a permanent
  // sold-badge record blocks every later re-purchase of that badge.
  async sellBadge(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = this.catalog();
    const item = sellableBadgeOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    if (item.type !== 'badge') throw storeError('not-badge', 'Only badges can be sold back to the store.');
    const owned = new Set(this.state.claims[deviceId] || []);
    if (!owned.has(item.id)) throw storeError('not-owned', 'You do not own this badge.');
    const sold = new Set(this.state.soldBadges[deviceId] || []);
    if (sold.has(item.id)) throw storeError('badge-sold', 'This badge was already sold back to the store.');
    const myEvents = this.state.coinEvents.filter((event) => event.deviceId === deviceId);
    const paidCoins = latestOpenPurchaseCoins(myEvents, item.id);
    const soldCoins = badgeSellPrice(paidCoins);
    if (paidCoins <= 0 || soldCoins <= 0 || soldCoins >= paidCoins) {
      throw storeError('not-purchased', 'This badge cannot be sold back.');
    }
    owned.delete(item.id);
    this.state.claims[deviceId] = [...owned];
    const profile = this.#profile(deviceId);
    for (const [type, equippedId] of Object.entries(profile.equipped || {})) {
      if (equippedId === item.id) delete profile.equipped[type];
    }
    profile.updatedAt = Date.now();
    sold.add(item.id);
    if (!this.state.soldBadges) this.state.soldBadges = {};
    this.state.soldBadges[deviceId] = [...sold];
    const stored = this.state.catalog.find((entry) => entry.id === item.id);
    if (stored) stored.salesCount = Math.max(0, (stored.salesCount || 0) - 1);
    const wallet = this.#wallet(deviceId);
    wallet.balance += soldCoins;
    wallet.updatedAt = Date.now();
    this.#logCoinEvent(deviceId, soldCoins, 'badge-sell', item.id);
    this.#grantAchievementSync(deviceId, 'first-badge-sell');
    await this.#persist();
    return {
      profile: this.#shape(deviceId),
      wallet: walletShape(wallet, deviceId),
      soldCoins,
      paidCoins
    };
  }

  async getCoinHistory(deviceIdValue, limitValue = 50) {
    const deviceId = requireDeviceId(deviceIdValue);
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(limitValue) || 50)));
    return this.state.coinEvents
      .filter((event) => event.deviceId === deviceId)
      .slice(-limit)
      .reverse()
      .map((event) => ({ ...event }));
  }

  async getDesignerStats(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const items = this.catalog().filter((item) => item.designerDeviceId === deviceId);
    const totalSales = items.reduce((sum, item) => sum + (item.salesCount || 0), 0);
    const grossCoins = items.reduce((sum, item) => sum + (item.salesCount || 0) * (item.priceCoins || 0), 0);
    const commissionCoins = items.reduce(
      (sum, item) => sum + (item.salesCount || 0) * designerCommission(item.priceCoins || 0), 0
    );
    return {
      deviceId,
      items,
      itemCount: items.length,
      totalSales,
      grossCoins,
      commissionCoins,
      wallet: await this.getWallet(deviceId)
    };
  }

  async updateDesignerItem(deviceIdValue, itemIdValue, patch = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const itemId = String(itemIdValue || patch?.id || '');
    const existing = this.state.catalog.find((entry) => entry.id === itemId);
    if (!existing) throw storeError('invalid-item', 'That store item does not exist.');
    if (existing.designerDeviceId !== deviceId) throw storeError('not-designer', 'Only the designer can edit this design.');
    const rebuilt = buildDesignerItem({
      ...existing,
      ...patch,
      id: existing.id,
      type: existing.type,
      payload: patch?.payload ?? existing.payload,
      priceCoins: patch?.priceCoins ?? patch?.price_coins ?? existing.priceCoins,
      price: patch?.price ?? existing.price
    }, deviceId);
    const index = this.state.catalog.findIndex((entry) => entry.id === itemId);
    const updated = { ...structuredClone(rebuilt), salesCount: existing.salesCount || 0 };
    this.state.catalog[index] = updated;
    await this.#persist();
    return { item: structuredClone(updated), profile: this.#shape(deviceId), wallet: await this.getWallet(deviceId) };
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
    const run = async () => {
      const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      await fs.writeFile(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await fs.rename(temporaryPath, this.filePath);
    };
    // v15.23 review: the queue must survive a failed write. Chaining
    // .then() onto a rejected promise skips every later write forever;
    // run both ways and log instead of poisoning the queue.
    this.writeQueue = this.writeQueue.then(run, run).catch((error) => {
      this.log.warn?.(`Hush Store save failed: ${error?.message || error}`);
    });
    return this.writeQueue;
  }
}

function throwSupabaseError(operation, error) {
  if (!error) return;
  if (error.code === 'PGRST205') {
    throw new Error(
      `Supabase schema is not installed or its schema cache is stale. Apply supabase/migrations/20261213000000_hush_store.sql (and, for badges, supabase/migrations/20261216000000_hush_store_badges.sql) in the Supabase SQL Editor, then restart Hush. Original error: ${error.message}`,
      { cause: error }
    );
  }
  throw new Error(`Supabase ${operation} failed: ${error.message}`, { cause: error });
}

function catalogRow(item) {
  const priceCoins = Math.max(0, Math.trunc(Number(item.priceCoins) || 0));
  return {
    id: item.id,
    type: item.type,
    name_en: item.nameEn,
    name_ar: item.nameAr,
    description_en: item.descriptionEn,
    description_ar: item.descriptionAr,
    price: priceCoins > 0 ? 'coins' : 'free',
    price_coins: priceCoins,
    designer_device_id: item.designerDeviceId || null,
    sales_count: Math.max(0, Math.trunc(Number(item.salesCount) || 0)),
    payload: structuredClone(item.payload),
    sort_order: item.sortOrder,
    active: true
  };
}

function walletRowToShape(row, deviceId) {
  return walletShape({
    balance: Math.trunc(Number(row?.balance) || 0),
    adDay: String(row?.ad_day || row?.adDay || ''),
    adCount: Math.trunc(Number(row?.ad_count ?? row?.adCount) || 0),
    achievements: Array.isArray(row?.achievements)
      ? row.achievements.map(String).filter((key) => key in COIN_ACHIEVEMENTS)
      : []
  }, deviceId);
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
      [PROFILES_TABLE, 'device_id'],
      [WALLETS_TABLE, 'device_id'],
      [COIN_EVENTS_TABLE, 'device_id'],
      [SOLD_BADGES_TABLE, 'device_id']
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
      // v15.21: seed any catalog items this install predates (badges)
      // without touching rows that already exist (sales counters safe).
      const knownIds = new Set(catalog.map((item) => item.id));
      const missing = STORE_CATALOG.filter((item) => !knownIds.has(item.id));
      if (missing.length) {
        const { error } = await this.client.from(ITEMS_TABLE).upsert(missing.map(catalogRow));
        throwSupabaseError('seed missing store catalog items', error);
        this.catalogCache = sortedStoreCatalog([...catalog, ...structuredClone(missing)]);
      } else {
        this.catalogCache = catalog;
      }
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

  async #soldBadgeIds(deviceId) {
    const { data, error } = await this.client
      .from(SOLD_BADGES_TABLE)
      .select('item_id')
      .eq('device_id', deviceId);
    throwSupabaseError('load sold badges', error);
    return new Set((data || []).map((row) => String(row.item_id || '')).filter(isStoreItemId));
  }

  async getUser(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const ownedIds = await this.#ownedIds(deviceId);
    const soldBadgeIds = await this.#soldBadgeIds(deviceId);
    const profile = await this.#profileRow(deviceId);
    return profileShape({
      deviceId,
      displayName: profile?.display_name || '',
      catalog,
      ownedIds,
      equipped: profile?.equipped || {},
      soldBadgeIds: [...soldBadgeIds]
    });
  }

  async #walletRow(deviceId) {
    const { data, error } = await this.client
      .from(WALLETS_TABLE)
      .select('*')
      .eq('device_id', deviceId)
      .maybeSingle();
    throwSupabaseError('load store wallet', error);
    return data || null;
  }

  async #ensureWallet(deviceId) {
    const existing = await this.#walletRow(deviceId);
    if (existing) return existing;
    const row = { device_id: deviceId, balance: 0, ad_day: '', ad_count: 0, achievements: [] };
    const { error } = await this.client.from(WALLETS_TABLE).upsert(row);
    throwSupabaseError('create store wallet', error);
    return row;
  }

  async #saveWallet(deviceId, patch) {
    const { error } = await this.client.from(WALLETS_TABLE).upsert({ device_id: deviceId, ...patch });
    throwSupabaseError('save store wallet', error);
  }

  async #logCoinEvent(deviceId, delta, reason, refId, balanceAfter) {
    const { error } = await this.client.from(COIN_EVENTS_TABLE).insert({
      device_id: deviceId,
      delta,
      reason: String(reason || '').slice(0, 48),
      ref_id: String(refId || '').slice(0, 64),
      balance_after: balanceAfter
    });
    throwSupabaseError('log coin event', error);
  }

  async getWallet(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    return walletRowToShape(await this.#ensureWallet(deviceId), deviceId);
  }

  async claimAdReward(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const row = await this.#ensureWallet(deviceId);
    const today = adDayKey();
    const claimed = String(row.ad_day || '') === today ? Math.max(0, Math.trunc(Number(row.ad_count) || 0)) : 0;
    const limit = dailyAdLimit(deviceId, today);
    if (claimed >= limit) throw storeError('ad-limit', 'You already earned today’s ad coins. Come back tomorrow.');
    const balance = Math.max(0, Math.trunc(Number(row.balance) || 0)) + 1;
    await this.#saveWallet(deviceId, {
      balance,
      ad_day: today,
      ad_count: claimed + 1,
      achievements: Array.isArray(row.achievements) ? row.achievements : []
    });
    await this.#logCoinEvent(deviceId, 1, 'ad', today, balance);
    return this.getWallet(deviceId);
  }

  async grantAchievement(deviceIdValue, keyValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const key = String(keyValue || '');
    if (!(key in COIN_ACHIEVEMENTS)) throw storeError('invalid-achievement', 'Unknown achievement.');
    const row = await this.#ensureWallet(deviceId);
    const achievements = Array.isArray(row.achievements) ? row.achievements.map(String) : [];
    if (achievements.includes(key)) {
      return { granted: false, amount: 0, wallet: walletRowToShape(row, deviceId) };
    }
    const amount = COIN_ACHIEVEMENTS[key];
    const balance = Math.max(0, Math.trunc(Number(row.balance) || 0)) + amount;
    achievements.push(key);
    await this.#saveWallet(deviceId, {
      balance,
      ad_day: String(row.ad_day || ''),
      ad_count: Math.trunc(Number(row.ad_count) || 0),
      achievements
    });
    await this.#logCoinEvent(deviceId, amount, `achievement:${key}`, key, balance);
    return { granted: true, amount, wallet: await this.getWallet(deviceId) };
  }

  async publish(deviceIdValue, input = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const item = buildDesignerItem(input, deviceId);
    const catalog = await this.#catalog();
    const existing = catalog.find((entry) => entry.id === item.id);
    if (existing && existing.designerDeviceId !== deviceId) {
      throw storeError('item-exists', 'That design id is already taken by another designer.');
    }
    const row = catalogRow({ ...item, salesCount: existing?.salesCount || 0 });
    const { error } = await this.client.from(ITEMS_TABLE).upsert(row);
    throwSupabaseError('publish store item', error);
    const { error: claimError } = await this.client.from(CLAIMS_TABLE).upsert({ device_id: deviceId, item_id: item.id });
    throwSupabaseError('claim published item', claimError);
    await this.grantAchievement(deviceId, 'first-publish');
    this.catalogCache = null;
    const fresh = (await this.#catalog()).find((entry) => entry.id === item.id) || structuredClone(item);
    return {
      item: fresh,
      profile: await this.getUser(deviceId),
      wallet: await this.getWallet(deviceId)
    };
  }

  async claim(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    const ownedIds = await this.#ownedIds(deviceId);
    // v15.21: a badge sold back to the store is gone for this device forever.
    if (item.type === 'badge' && (await this.#soldBadgeIds(deviceId)).has(item.id)) {
      throw storeError('badge-sold', 'This badge was sold back to the store and can never be bought again.');
    }
    // Free items never touch the wallet tables (keeps the v15.8 path intact).
    if (!ownedIds.has(item.id) && item.price === 'coins' && item.priceCoins > 0) {
      const row = await this.#ensureWallet(deviceId);
      const balance = Math.max(0, Math.trunc(Number(row.balance) || 0));
      if (balance < item.priceCoins) {
        throw storeError('insufficient-coins', 'Not enough Hush Coins for this design yet. Watch an ad or earn achievement coins.');
      }
      const nextBalance = balance - item.priceCoins;
      await this.#saveWallet(deviceId, {
        balance: nextBalance,
        ad_day: String(row.ad_day || ''),
        ad_count: Math.trunc(Number(row.ad_count) || 0),
        achievements: Array.isArray(row.achievements) ? row.achievements : []
      });
      await this.#logCoinEvent(deviceId, -item.priceCoins, 'purchase', item.id, nextBalance);
      const { error: salesError } = await this.client
        .from(ITEMS_TABLE)
        .update({ sales_count: (item.salesCount || 0) + 1 })
        .eq('id', item.id);
      throwSupabaseError('record store sale', salesError);
      this.catalogCache = null;
      // v15.10: designer commission (80%, min 1) + sale achievements.
      if (item.designerDeviceId && item.designerDeviceId !== deviceId) {
        const commission = designerCommission(item.priceCoins);
        if (commission > 0) {
          const designerRow = await this.#ensureWallet(item.designerDeviceId);
          const designerBalance = Math.max(0, Math.trunc(Number(designerRow.balance) || 0)) + commission;
          await this.#saveWallet(item.designerDeviceId, {
            balance: designerBalance,
            ad_day: String(designerRow.ad_day || ''),
            ad_count: Math.trunc(Number(designerRow.ad_count) || 0),
            achievements: Array.isArray(designerRow.achievements) ? designerRow.achievements : []
          });
          await this.#logCoinEvent(item.designerDeviceId, commission, 'sale-commission', item.id, designerBalance);
        }
        await this.grantAchievement(item.designerDeviceId, 'first-sale').catch(() => {});
        if ((item.salesCount || 0) + 1 >= 5) {
          await this.grantAchievement(item.designerDeviceId, 'seller-5').catch(() => {});
        }
      }
      await this.grantAchievement(deviceId, 'first-purchase').catch(() => {});
    }
    const alreadyOwned = ownedIds.has(item.id);
    const { error } = await this.client.from(CLAIMS_TABLE).upsert({ device_id: deviceId, item_id: item.id });
    throwSupabaseError('claim store item', error);
    if (!alreadyOwned && ownedIds.size + 1 >= 5) {
      await this.grantAchievement(deviceId, 'collector-5').catch(() => {});
    }
    if (!alreadyOwned && item.type === 'badge') {
      await this.grantAchievement(deviceId, 'first-badge').catch(() => {});
    }
    return this.getUser(deviceId);
  }

  async #coinEvents(deviceId) {
    const { data, error } = await this.client
      .from(COIN_EVENTS_TABLE)
      .select('*')
      .eq('device_id', deviceId)
      .limit(500);
    throwSupabaseError('load coin history', error);
    return (data || []).map((row, index) => {
      const atRaw = row.created_at ?? row.at ?? null;
      const at = Number.isFinite(Date.parse(atRaw)) ? Date.parse(atRaw)
        : (Number.isFinite(Number(atRaw)) ? Number(atRaw) : 0);
      return {
        _index: index,
        deviceId,
        delta: Math.trunc(Number(row.delta) || 0),
        reason: String(row.reason || ''),
        refId: String(row.ref_id ?? row.refId ?? ''),
        balanceAfter: Math.max(0, Math.trunc(Number(row.balance_after ?? row.balanceAfter) || 0)),
        at
      };
    });
  }

  async getCoinHistory(deviceIdValue, limitValue = 50) {
    const deviceId = requireDeviceId(deviceIdValue);
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(limitValue) || 50)));
    const events = await this.#coinEvents(deviceId);
    events.sort((a, b) => (b.at - a.at) || (b._index - a._index));
    return events.slice(0, limit).map(({ _index, ...event }) => event);
  }

  async refund(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const item = catalogItemOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    const ownedIds = await this.#ownedIds(deviceId);
    if (!ownedIds.has(item.id)) throw storeError('not-owned', 'You do not own this item.');
    if (item.price !== 'coins' || item.priceCoins <= 0) {
      throw storeError('not-purchased', 'Only coin purchases can be refunded.');
    }
    const events = await this.#coinEvents(deviceId);
    // Repay the amount actually paid (latest purchase event), not the
    // current catalog price; a re-purchase after a refund is refundable.
    let paidCoins = 0;
    let lastPurchaseIndex = -1;
    let lastRefundIndex = -1;
    for (const event of events) {
      if (event.refId !== item.id) continue;
      const eventIndex = Number(event._index) || 0;
      if (event.reason === 'purchase' && event.delta < 0 && eventIndex >= lastPurchaseIndex) {
        lastPurchaseIndex = eventIndex;
        paidCoins = Math.abs(Math.trunc(Number(event.delta) || 0));
      }
      if (event.reason === 'refund') {
        lastRefundIndex = Math.max(lastRefundIndex, eventIndex);
      }
    }
    if (lastPurchaseIndex < 0 || lastPurchaseIndex < lastRefundIndex || paidCoins <= 0) {
      throw storeError('not-purchased', 'This purchase cannot be refunded.');
    }
    ownedIds.delete(item.id);
    const { error: deleteError } = await this.client
      .from(CLAIMS_TABLE)
      .delete()
      .eq('device_id', deviceId)
      .eq('item_id', item.id);
    throwSupabaseError('refund store claim', deleteError);
    const profileRow = await this.#profileRow(deviceId);
    const equipped = sanitizeEquipped(profileRow?.equipped || {}, new Map(catalog.map((e2) => [e2.id, e2])), ownedIds);
    const { error: profileError } = await this.client.from(PROFILES_TABLE).upsert({
      device_id: deviceId,
      display_name: profileRow?.display_name || '',
      equipped
    });
    throwSupabaseError('refund store profile', profileError);
    const { error: salesError } = await this.client
      .from(ITEMS_TABLE)
      .update({ sales_count: Math.max(0, (item.salesCount || 0) - 1) })
      .eq('id', item.id);
    throwSupabaseError('refund store sale', salesError);
    this.catalogCache = null;
    const row = await this.#ensureWallet(deviceId);
    const balance = Math.max(0, Math.trunc(Number(row.balance) || 0)) + paidCoins;
    await this.#saveWallet(deviceId, {
      balance,
      ad_day: String(row.ad_day || ''),
      ad_count: Math.trunc(Number(row.ad_count) || 0),
      achievements: Array.isArray(row.achievements) ? row.achievements : []
    });
    await this.#logCoinEvent(deviceId, paidCoins, 'refund', item.id, balance);
    let commissionClawed = 0;
    if (item.designerDeviceId && item.designerDeviceId !== deviceId) {
      const commission = designerCommission(paidCoins);
      const designerRow = await this.#ensureWallet(item.designerDeviceId);
      const designerBalance = Math.max(0, Math.trunc(Number(designerRow.balance) || 0));
      commissionClawed = Math.min(commission, designerBalance);
      if (commissionClawed > 0) {
        const nextDesignerBalance = designerBalance - commissionClawed;
        await this.#saveWallet(item.designerDeviceId, {
          balance: nextDesignerBalance,
          ad_day: String(designerRow.ad_day || ''),
          ad_count: Math.trunc(Number(designerRow.ad_count) || 0),
          achievements: Array.isArray(designerRow.achievements) ? designerRow.achievements : []
        });
        await this.#logCoinEvent(item.designerDeviceId, -commissionClawed, 'commission-clawback', item.id, nextDesignerBalance);
      }
    }
    await this.grantAchievement(deviceId, 'first-refund').catch(() => {});
    return {
      profile: await this.getUser(deviceId),
      wallet: await this.getWallet(deviceId),
      refundedCoins: paidCoins,
      commissionClawed
    };
  }

  // v15.21: sell a badge back to the store exactly once — 50% of the
  // price actually paid, ownership removed, permanent sold record.
  async sellBadge(deviceIdValue, itemIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const item = sellableBadgeOrThrow(new Map(catalog.map((entry) => [entry.id, entry])), itemIdValue);
    if (item.type !== 'badge') throw storeError('not-badge', 'Only badges can be sold back to the store.');
    const ownedIds = await this.#ownedIds(deviceId);
    if (!ownedIds.has(item.id)) throw storeError('not-owned', 'You do not own this badge.');
    if ((await this.#soldBadgeIds(deviceId)).has(item.id)) {
      throw storeError('badge-sold', 'This badge was already sold back to the store.');
    }
    const events = await this.#coinEvents(deviceId);
    const paidCoins = latestOpenPurchaseCoins(events, item.id);
    const soldCoins = badgeSellPrice(paidCoins);
    if (paidCoins <= 0 || soldCoins <= 0 || soldCoins >= paidCoins) {
      throw storeError('not-purchased', 'This badge cannot be sold back.');
    }
    ownedIds.delete(item.id);
    const { error: deleteError } = await this.client
      .from(CLAIMS_TABLE)
      .delete()
      .eq('device_id', deviceId)
      .eq('item_id', item.id);
    throwSupabaseError('sell badge claim', deleteError);
    const { error: soldError } = await this.client.from(SOLD_BADGES_TABLE).upsert({
      device_id: deviceId,
      item_id: item.id,
      price_paid: paidCoins,
      sell_price: soldCoins
    });
    throwSupabaseError('record sold badge', soldError);
    const profileRow = await this.#profileRow(deviceId);
    const equipped = sanitizeEquipped(profileRow?.equipped || {}, new Map(catalog.map((e2) => [e2.id, e2])), ownedIds);
    const { error: profileError } = await this.client.from(PROFILES_TABLE).upsert({
      device_id: deviceId,
      display_name: profileRow?.display_name || '',
      equipped
    });
    throwSupabaseError('sell badge profile', profileError);
    const { error: salesError } = await this.client
      .from(ITEMS_TABLE)
      .update({ sales_count: Math.max(0, (item.salesCount || 0) - 1) })
      .eq('id', item.id);
    throwSupabaseError('sell badge sale', salesError);
    this.catalogCache = null;
    const row = await this.#ensureWallet(deviceId);
    const balance = Math.max(0, Math.trunc(Number(row.balance) || 0)) + soldCoins;
    await this.#saveWallet(deviceId, {
      balance,
      ad_day: String(row.ad_day || ''),
      ad_count: Math.trunc(Number(row.ad_count) || 0),
      achievements: Array.isArray(row.achievements) ? row.achievements : []
    });
    await this.#logCoinEvent(deviceId, soldCoins, 'badge-sell', item.id, balance);
    await this.grantAchievement(deviceId, 'first-badge-sell').catch(() => {});
    return {
      profile: await this.getUser(deviceId),
      wallet: await this.getWallet(deviceId),
      soldCoins,
      paidCoins
    };
  }

  async getDesignerStats(deviceIdValue) {
    const deviceId = requireDeviceId(deviceIdValue);
    const catalog = await this.#catalog();
    const items = catalog.filter((item) => item.designerDeviceId === deviceId);
    const totalSales = items.reduce((sum, item) => sum + (item.salesCount || 0), 0);
    const grossCoins = items.reduce((sum, item) => sum + (item.salesCount || 0) * (item.priceCoins || 0), 0);
    const commissionCoins = items.reduce(
      (sum, item) => sum + (item.salesCount || 0) * designerCommission(item.priceCoins || 0), 0
    );
    return {
      deviceId,
      items,
      itemCount: items.length,
      totalSales,
      grossCoins,
      commissionCoins,
      wallet: await this.getWallet(deviceId)
    };
  }

  async updateDesignerItem(deviceIdValue, itemIdValue, patch = {}) {
    const deviceId = requireDeviceId(deviceIdValue);
    const itemId = String(itemIdValue || patch?.id || '');
    const catalog = await this.#catalog();
    const existing = catalog.find((entry) => entry.id === itemId);
    if (!existing) throw storeError('invalid-item', 'That store item does not exist.');
    if (existing.designerDeviceId !== deviceId) throw storeError('not-designer', 'Only the designer can edit this design.');
    const rebuilt = buildDesignerItem({
      ...existing,
      ...patch,
      id: existing.id,
      type: existing.type,
      payload: patch?.payload ?? existing.payload,
      priceCoins: patch?.priceCoins ?? patch?.price_coins ?? existing.priceCoins,
      price: patch?.price ?? existing.price
    }, deviceId);
    const row = catalogRow({ ...rebuilt, salesCount: existing.salesCount || 0 });
    const { error } = await this.client.from(ITEMS_TABLE).upsert(row);
    throwSupabaseError('update store item', error);
    this.catalogCache = null;
    const fresh = (await this.#catalog()).find((entry) => entry.id === itemId) || structuredClone(rebuilt);
    return { item: fresh, profile: await this.getUser(deviceId), wallet: await this.getWallet(deviceId) };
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
      'supabase/migrations/20261213000000_hush_store.sql (and the later store migrations, incl. 20261216000000_hush_store_badges.sql) in the Supabase SQL Editor, ' +
      'then restart Hush to enable cloud store storage.'
    );
    return new LocalHushStoreStore({ dataDir, log }).init();
  }
  return store;
}
