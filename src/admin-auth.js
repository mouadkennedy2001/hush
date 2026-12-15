/**
 * Site-admin authentication (v15.15).
 *
 * The admin key is NEVER stored or shipped in plain text:
 * - Only a scrypt hash (`scrypt$N$r$p$saltB64$hashB64`) is kept — in the
 *   HUSH_ADMIN_KEY_HASH env var when set, otherwise the built-in fallback
 *   hash below (so every deployment — localhost, Render, Vercel — unlocks
 *   with the same key out of the box).
 * - HUSH_ADMIN_KEY (plain text, server env only) may override both; it is
 *   hashed once at startup and used only for server-to-server peer probes.
 *   It must never be committed or placed in public/.
 * - Unlocking exchanges the key for a short-lived HMAC session token
 *   (8h, stateless). The HMAC secret is NEVER derived from the stored
 *   hash (the built-in fallback hash ships in this source file, so a
 *   derived secret would be computable by anyone — v15.23 review): it is
 *   HUSH_ADMIN_SESSION_SECRET when set (use this on multi-instance
 *   deployments so sessions survive restarts), otherwise a fresh random
 *   secret per process (restarting invalidates admin sessions).
 * - Verification always pays the full scrypt cost and finishes with a
 *   timing-safe comparison, so wrong guesses leak nothing through timing.
 */

import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

export const ADMIN_AUTH_VERSION = '1.0.0';
export const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

// scrypt hash of the owner's admin key (generated 2026-12-14). The plain
// key itself exists only in the owner's .env / deployment env vars.
// Rotate by setting HUSH_ADMIN_KEY_HASH (or HUSH_ADMIN_KEY) in the env.
export const BUILT_IN_ADMIN_KEY_HASH =
  'scrypt$16384$8$1$hIeiqY5cZ8QpxxisnjTcaw==$bdkkaxjxHDyEW0y7ggvxl/hNCPsMfhUQoxtgcwiop5WDAyNM1whWXPZdmYJHKCxm+cR2naLwIudjTEQZAnnEAA==';

const MAXMEM = 64 * 1024 * 1024;

/** Parse `scrypt$N$r$p$saltB64$hashB64`. Returns null for anything malformed. */
export function parseScryptHash(stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 2 ** 20 || (N & (N - 1)) !== 0) return null;
  if (r < 1 || r > 32 || p < 1 || p > 16) return null;
  let salt;
  let hash;
  try {
    salt = Buffer.from(parts[4], 'base64');
    hash = Buffer.from(parts[5], 'base64');
  } catch {
    return null;
  }
  if (!salt.length || salt.length > 64 || !hash.length || hash.length > 128) return null;
  return { N, r, p, salt, hash };
}

/** Synchronous scrypt hash string (startup-time use for env plain keys). */
export function hashAdminKeySync(key, salt = randomBytes(16)) {
  const hash = scryptSync(String(key ?? ''), salt, 64, { N: 16384, r: 8, p: 1, maxmem: MAXMEM });
  return ['scrypt', '16384', '8', '1', salt.toString('base64'), hash.toString('base64')].join('$');
}

function safeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export class AdminAuth {
  constructor({ env = process.env, now = Date.now, ttlMs = ADMIN_SESSION_TTL_MS, builtInHash = BUILT_IN_ADMIN_KEY_HASH } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    let stored = '';
    const envHash = String(env.HUSH_ADMIN_KEY_HASH || '').trim();
    const envKey = String(env.HUSH_ADMIN_KEY || '');
    // The plain key (when env-set) is always kept for server-to-server
    // peer calls, even when an explicit hash takes priority for unlock:
    // the receiving deployment verifies it against its own stored hash,
    // so a mismatched pair simply fails there. Without this, setting
    // both HASH and KEY silently disabled cross-site management.
    this.peerKey = envKey;
    if (envHash && parseScryptHash(envHash)) {
      stored = envHash;
    } else if (envKey) {
      stored = hashAdminKeySync(envKey);
    } else {
      stored = builtInHash;
    }
    this.storedHash = stored;
    this.parsed = parseScryptHash(stored);
    // HMAC secret: explicit env secret (multi-instance deploys) or a fresh
    // random per-process secret. Never derived from the stored hash — the
    // built-in fallback hash is public source, so a derived secret would
    // let anyone forge admin session tokens without the key (v15.23).
    const envSecret = String(env.HUSH_ADMIN_SESSION_SECRET || '').trim();
    this.secret = envSecret
      ? createHash('sha256').update(`hush-admin-session:${envSecret}`).digest()
      : randomBytes(32);
  }

  /** Constant-work verification of a candidate key against the stored hash. */
  async verify(candidate) {
    const parsed = this.parsed;
    if (!parsed) return false;
    try {
      const derived = await scryptAsync(String(candidate ?? ''), parsed.salt, parsed.hash.length, {
        N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAXMEM
      });
      return safeEqualBytes(Buffer.from(derived), parsed.hash);
    } catch {
      return false;
    }
  }

  /** Mint a stateless session token: `v1.<expiresAtMs>.<hmacB64url>`. */
  issueToken() {
    const expiresAt = this.now() + this.ttlMs;
    const payload = `v1.${expiresAt}`;
    const sig = createHmac('sha256', this.secret).update(payload).digest('base64url');
    return { token: `${payload}.${sig}`, expiresAt };
  }

  verifyToken(token) {
    const raw = String(token ?? '');
    const parts = raw.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return { ok: false };
    const expiresAt = Number(parts[1]);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) return { ok: false };
    const expected = createHmac('sha256', this.secret).update(`v1.${parts[1]}`).digest();
    let given;
    try { given = Buffer.from(parts[2], 'base64url'); } catch { return { ok: false }; }
    if (!safeEqualBytes(given, expected)) return { ok: false };
    return { ok: true, expiresAt };
  }

  /** Pull the session token from Authorization: Bearer or X-Hush-Admin-Token. */
  tokenFromRequest(req) {
    const header = String(req?.get?.('Authorization') || req?.headers?.authorization || '');
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (match) return match[1].trim();
    return String(req?.get?.('X-Hush-Admin-Token') || req?.headers?.['x-hush-admin-token'] || '');
  }

  /** Plain-text key for server-to-server peer calls ('' unless env-set). */
  peerKeyForPeers() {
    return this.peerKey;
  }
}

export function createAdminAuth(options = {}) {
  return new AdminAuth(options);
}

export default { AdminAuth, createAdminAuth, hashAdminKeySync, parseScryptHash, BUILT_IN_ADMIN_KEY_HASH };
