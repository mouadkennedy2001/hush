/**
 * Game artwork + live player counts for "Playing now" activities (v15.20).
 *
 * Artwork: Steam's public CDN serves capsule/header images by appid with no
 * API key. Known titles resolve instantly from the table below; any other
 * game name is looked up once via Steam's public store-search API and the
 * appid is cached locally (localStorage `hush:gameArt`). Everything fails
 * soft: no match / offline / blocked → the caller keeps the gamepad icon.
 *
 * Player counter: same-origin GET /api/steam/players (server-side Steam Web
 * API, needs STEAM_API_KEY on the host). Without a key the server answers
 * available:false and the counter simply never renders.
 *
 * Pure helpers (normalize/urls/format) are exported for tests; DOM-touching
 * helpers are guarded so importing this module in Node is safe.
 */

import { t } from './i18n.js';

const ART_CACHE_KEY = 'hush:gameArt';
const PLAYER_CACHE_MS = 60_000;
const PLAYER_UNAVAILABLE_MS = 300_000;
const MAX_CACHE_ENTRIES = 100;

/** Strip accents/punctuation so "Baldur's Gate 3" ≡ "baldurs gate 3". */
export function normalizeGameName(name) {
  return String(name ?? '')
    .replace(/[™®©]/g, '') // before NFKD: ™ would otherwise decompose to "tm"
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function cleanSteamAppId(raw) {
  const value = String(raw ?? '').trim();
  return /^\d{1,7}$/.test(value) ? value : '';
}

/** 460×215 header image (chips/profiles). */
export function steamHeaderUrl(appid) {
  const id = cleanSteamAppId(appid);
  return id ? `https://cdn.fastly.steamstatic.com/steam/apps/${id}/header.jpg` : '';
}

/** 616×353 capsule image (profile card banner). */
export function steamCapsuleUrl(appid) {
  const id = cleanSteamAppId(appid);
  return id ? `https://cdn.fastly.steamstatic.com/steam/apps/${id}/capsule_616x353.jpg` : '';
}

// Well-known Steam titles → appid (aliases included). Keys are normalized
// display names; the same normalization is applied to incoming activities
// (detected names come from the desktop app's own game database).
const KNOWN_STEAM_GAMES = [
  ['Counter-Strike 2', '730'], ['CS2', '730'],
  ['Dota 2', '570'],
  ['Team Fortress 2', '440'],
  ['Portal 2', '620'],
  ['Terraria', '105600'],
  ['Grand Theft Auto V', '271590'], ['GTA V', '271590'], ['GTA 5', '271590'],
  ['Rust', '252490'],
  ['PUBG: Battlegrounds', '578080'], ['PUBG', '578080'],
  ['Apex Legends', '1172470'],
  ['Elden Ring', '1245620'],
  ["Baldur's Gate 3", '1086940'],
  ['Helldivers 2', '553850'],
  ['Palworld', '1623730'],
  ['Dead by Daylight', '381210'],
  ['Destiny 2', '1085660'],
  ['Rainbow Six Siege', '359550'],
  ['Overwatch 2', '2357570'],
  ['Stardew Valley', '413150'],
  ['The Sims 4', '1222670'],
  ['Tekken 8', '1771300'],
  ['Street Fighter 6', '1364780'],
  ['Rocket League', '252950'],
  ['Warframe', '230410'],
  ['Lost Ark', '1599340'],
  ['ARMA Reforger', '1873540'],
  ['STALKER 2', '1643320']
];
const KNOWN_BY_NAME = new Map(
  KNOWN_STEAM_GAMES.map(([name, appid]) => [normalizeGameName(name), appid])
);

/** Synchronous appid resolution: activity.appid first, then the name table. */
export function knownSteamAppId(activityOrName) {
  if (!activityOrName) return '';
  if (typeof activityOrName === 'object') {
    const fromField = cleanSteamAppId(activityOrName.appid);
    if (fromField) return fromField;
    return KNOWN_BY_NAME.get(normalizeGameName(activityOrName.name)) || '';
  }
  return KNOWN_BY_NAME.get(normalizeGameName(activityOrName)) || '';
}

/* ---------------- name → appid lookup (cached) ---------------- */

let memoryCache = null; // Map<normalizedName, appid>

// v15.23 review: negative cache (memory-only) — a name Steam doesn't know
// used to re-hit store-search on every chip render forever.
const missCache = new Map(); // normalizedName → expiresAtMs
const MISS_TTL_MS = 10 * 60 * 1000;

function loadCache() {
  if (memoryCache) return memoryCache;
  memoryCache = new Map();
  try {
    const raw = localStorage.getItem(ART_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          const appid = cleanSteamAppId(value);
          if (appid) memoryCache.set(key, appid);
        }
      }
    }
  } catch { /* private mode / Node: memory-only cache */ }
  return memoryCache;
}

function saveCache() {
  try {
    const entries = [...loadCache().entries()];
    while (entries.length > MAX_CACHE_ENTRIES) entries.shift();
    localStorage.setItem(ART_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* memory-only */ }
}

function cachedAppId(normalizedName) {
  return loadCache().get(normalizedName) || '';
}

export function steamSearchUrl(term) {
  return `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(term)}&cc=US&l=en&limit=5`;
}

/**
 * Resolve a game name to a Steam appid: known table → local cache → one
 * store-search fetch. Returns '' when nothing plausible matches.
 */
export async function lookupSteamAppId(name, { fetchFn } = {}) {
  const normalized = normalizeGameName(name);
  if (!normalized) return '';
  const known = KNOWN_BY_NAME.get(normalized) || cachedAppId(normalized);
  if (known) return known;
  const missUntil = missCache.get(normalized) || 0;
  if (missUntil > Date.now()) return '';
  if (missUntil) missCache.delete(normalized);
  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return '';
  try {
    const res = await doFetch(steamSearchUrl(String(name).trim().slice(0, 64)));
    if (!res?.ok) {
      missCache.set(normalized, Date.now() + MISS_TTL_MS);
      return '';
    }
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const item of items) {
      const appid = cleanSteamAppId(item?.id);
      if (!appid) continue;
      const itemName = normalizeGameName(item.name);
      if (itemName === normalized) {
        loadCache().set(normalized, appid);
        saveCache();
        return appid;
      }
    }
    // No exact match: accept the first result that contains the query (or
    // is contained in it) — store search already ranks by relevance.
    for (const item of items) {
      const appid = cleanSteamAppId(item?.id);
      if (!appid) continue;
      const itemName = normalizeGameName(item.name);
      if (itemName && (itemName.includes(normalized) || normalized.includes(itemName))) {
        loadCache().set(normalized, appid);
        saveCache();
        return appid;
      }
    }
  } catch { /* offline / CORS / blocked: no artwork */ }
  missCache.set(normalized, Date.now() + MISS_TTL_MS);
  return '';
}

/** Full artwork resolution for an activity ('' appid when unknown). */
export async function resolveGameArt(activity, options = {}) {
  const appid = knownSteamAppId(activity) || await lookupSteamAppId(activity?.name, options);
  if (!appid) return null;
  return { appid, headerUrl: steamHeaderUrl(appid), capsuleUrl: steamCapsuleUrl(appid) };
}

/* ---------------- live player counter ---------------- */

/** Compact count: 950 → "950", 15400 → "15.4K", 1250000 → "1.3M". */
export function formatPlayerCount(count) {
  const value = Number(count);
  if (!Number.isFinite(value) || value < 0) return '';
  const n = Math.trunc(value);
  if (n < 1000) return String(n);
  const trim = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  if (n < 1_000_000) return `${trim(Math.round(n / 100) / 10)}K`;
  return `${trim(Math.round(n / 100_000) / 10)}M`;
}

const playerCache = new Map(); // appid → { at, available, count }

/**
 * Current players for one appid via our own server (60s cache; a missing
 * STEAM_API_KEY is cached for 5 minutes so chips don't hammer the server).
 * @returns {Promise<{available: boolean, count: number|null}>}
 */
export async function fetchPlayerCount(appid, { fetchFn, now = Date.now(), ttlMs = PLAYER_CACHE_MS } = {}) {
  const id = cleanSteamAppId(appid);
  if (!id) return { available: false, count: null };
  const hit = playerCache.get(id);
  if (hit && now - hit.at < (hit.available ? ttlMs : PLAYER_UNAVAILABLE_MS)) {
    return { available: hit.available, count: hit.count };
  }
  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return { available: false, count: null };
  try {
    const res = await doFetch(`/api/steam/players?appid=${id}`);
    if (!res?.ok) {
      // v15.23 review: negative-cache failures too (short TTL) so a
      // broken endpoint isn't hammered by every chip render.
      playerCache.set(id, { at: now, available: false, count: null });
      return { available: false, count: null };
    }
    const data = await res.json();
    const available = data?.available === true;
    const rawCount = available ? Number(data?.players?.[id]) : NaN;
    const count = Number.isFinite(rawCount) && rawCount >= 0 ? Math.trunc(rawCount) : null;
    playerCache.set(id, { at: now, available, count });
    return { available, count };
  } catch {
    playerCache.set(id, { at: now, available: false, count: null });
    return { available: false, count: null };
  }
}

/* ---------------- DOM enhancement (chips / lines) ---------------- */

/**
 * Fire-and-forget upgrade of a playing chip/line: swap the gamepad icon for
 * the game's Steam header thumbnail, then append the live player counter
 * when the server can provide it. Safe to call on detached nodes.
 */
export function enhanceActivityElement(node, activity) {
  if (!node || node.dataset?.artEnhanced) return;
  if (node.dataset) node.dataset.artEnhanced = '1';
  void (async () => {
    const art = await resolveGameArt(activity).catch(() => null);
    if (!art) return;
    const icon = node.querySelector?.('.activity-chip-icon');
    if (icon && !node.querySelector('.activity-art-thumb')) {
      const img = document.createElement('img');
      img.className = 'activity-art-thumb';
      img.src = art.headerUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => img.remove(), { once: true });
      icon.before(img);
      img.addEventListener('load', () => icon.classList.add('is-hidden'), { once: true });
    }
    const { available, count } = await fetchPlayerCount(art.appid).catch(() => ({ available: false, count: null }));
    if (available && count != null && !node.querySelector('.activity-players')) {
      const badge = document.createElement('span');
      badge.className = 'activity-players';
      const label = t('activity.playingCount', { count: formatPlayerCount(count) });
      badge.textContent = label;
      badge.title = label;
      node.append(badge);
    }
  })();
}
