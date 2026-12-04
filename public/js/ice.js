// Shared ICE configuration for room and server calls.
//
// The server returns STUN + TURN servers (including short-lived TURN
// credentials) from /api/ice. If that request fails, calls still work on
// friendly networks using the built-in STUN list.

export const FALLBACK_ICE_SERVERS = Object.freeze([
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun3.l.google.com:19302'
    ]
  }
]);

const CACHE_MS = 45 * 60_000;
let pending = null;
let cached = null;
let cachedAt = 0;

function stringList(value) {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
  }
  return [];
}

function normalizeServer(server) {
  if (!server || typeof server !== 'object') return null;
  const urls = stringList(server.urls);
  if (!urls.length) return null;
  const normalized = { urls };
  if (typeof server.username === 'string' && server.username) {
    normalized.username = server.username;
  }
  if (typeof server.credential === 'string' && server.credential) {
    normalized.credential = server.credential;
  }
  return normalized;
}

function fallback() {
  return FALLBACK_ICE_SERVERS.map((server) => ({ urls: [...server.urls] }));
}

async function load() {
  if (typeof fetch !== 'function') return fallback();
  try {
    const response = await fetch('/api/ice', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) return fallback();
    const data = await response.json();
    const servers = Array.isArray(data?.iceServers)
      ? data.iceServers.map(normalizeServer).filter(Boolean)
      : [];
    return servers.length ? servers : fallback();
  } catch {
    return fallback();
  }
}

/** Resolve the ICE server list once, refreshing before short-lived TURN creds expire. */
export function getIceServers() {
  if (cached && Date.now() - cachedAt < CACHE_MS) return Promise.resolve(cached);
  if (pending) return pending;
  pending = load().then(
    (servers) => {
      cached = servers;
      cachedAt = Date.now();
      pending = null;
      return servers;
    },
    () => {
      pending = null;
      return fallback();
    }
  );
  return pending;
}
