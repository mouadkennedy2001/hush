// Steam live player counts (v15.20) behind an optional API key.
//
// GET /api/steam/players?appid=730,570 → { ok, available, players } using
// Steam's GetNumberOfCurrentPlayers endpoint. That endpoint needs a free
// Steam Web API key (STEAM_API_KEY env on the host); without one the handler
// answers available:false and clients simply hide the counter. Game artwork
// itself needs no key at all (public CDN capsule/header images keyed by the
// well-known appid), so the images work on every deployment.

export const STEAM_MAX_APPIDS = 10;
export const STEAM_PLAYERS_CACHE_MS = 60_000;
const STEAM_API_TIMEOUT_MS = 5_000;

/** Validate + dedupe a comma-separated appid list (digits only, max 10). */
export function parseSteamAppIds(input) {
  const parts = Array.isArray(input) ? input : String(input ?? '').split(',');
  const seen = new Set();
  for (const part of parts) {
    const value = String(part ?? '').trim();
    if (!/^\d{1,7}$/.test(value)) continue;
    seen.add(value);
    if (seen.size >= STEAM_MAX_APPIDS) break;
  }
  return [...seen];
}

export function steamPlayersUrl(appid, apiKey) {
  return `https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${encodeURIComponent(appid)}&key=${encodeURIComponent(apiKey)}`;
}

/**
 * Fetch current player counts for the appids (parallel, per-appid failures
 * are dropped, successes cached for STEAM_PLAYERS_CACHE_MS).
 * @returns {Promise<{available: boolean, players: Record<string, number>}>}
 */
export async function fetchSteamPlayerCounts(appids, {
  apiKey = '',
  fetchFn = fetch,
  cache = new Map(),
  now = Date.now(),
  ttlMs = STEAM_PLAYERS_CACHE_MS,
  timeoutMs = STEAM_API_TIMEOUT_MS
} = {}) {
  const valid = parseSteamAppIds(appids);
  if (!apiKey) return { available: false, players: {} };
  const players = {};
  const missing = [];
  for (const appid of valid) {
    const hit = cache.get(appid);
    if (hit && now - hit.at < ttlMs) players[appid] = hit.count;
    else {
      // v15.23 review: evict expired entries on sight so the cache does
      // not grow without bound across distinct appids.
      if (hit) cache.delete(appid);
      missing.push(appid);
    }
  }
  await Promise.all(missing.map(async (appid) => {
    try {
      const res = await fetchFn(steamPlayersUrl(appid, apiKey), { signal: AbortSignal.timeout(timeoutMs) });
      if (!res?.ok) return;
      const data = await res.json();
      const count = Number(data?.response?.player_count);
      if (Number.isFinite(count) && count >= 0) {
        const value = Math.trunc(count);
        players[appid] = value;
        cache.set(appid, { at: now, count: value });
      }
    } catch { /* one flaky appid must not fail the whole batch */ }
  }));
  // v15.23 review: sweep expired entries; hard-cap the cache size.
  if (cache.size > 1000) {
    for (const [key, entry] of cache) {
      if (now - entry.at >= ttlMs) cache.delete(key);
    }
    if (cache.size > 1000) cache.clear();
  }
  return { available: true, players };
}
