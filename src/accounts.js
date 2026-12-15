/**
 * Hush accounts, sessions and devices (v15.12).
 *
 * Two credential backends, one session model:
 *
 * - Supabase Auth (preferred in production): when SUPABASE_URL plus a
 *   publishable key are configured, sign-up / sign-in are delegated to
 *   Supabase Auth over its REST API, so passwords are hashed and verified
 *   by Supabase — never by this process. Hush then issues its OWN opaque
 *   session token (only the SHA-256 hash is stored) bound to one device,
 *   which is what makes instant per-device revocation possible.
 * - Local fallback: scrypt password hashes in data/accounts.json. Used
 *   for local development and tests, and whenever Supabase is absent —
 *   the store degrades instead of failing to start (same philosophy as
 *   src/store-store.js).
 *
 * v15.14 additions:
 * - Durable persistence: sessions/devices/profiles/tokens mirror into
 *   Supabase Postgres (src/account-store.js) when SUPABASE_SECRET_KEY is
 *   set, so accounts survive Render's ephemeral filesystem. Without the
 *   schema applied the store warns and falls back to the local file.
 * - Email verification + password reset: single-use tokens stored only
 *   as SHA-256 hashes (1h reset / 24h verify), mailed via Resend
 *   (src/email.js). In Supabase mode with a secret key the reset sets
 *   the password through the Supabase Admin API and revokes every
 *   Hush session; without one, Supabase's own recovery mail is used.
 * - Forgot/reset responses are enumeration-proof (always generic ok)
 *   and local logins spend equal scrypt work for unknown accounts.
 *
 * Hard rules:
 * - Passwords and raw session tokens are NEVER stored, logged, returned
 *   or written to metrics. Passwords exist only as scrypt hashes (local
 *   backend); sessions only as SHA-256 hashes of the bearer token.
 * - Revoking a device invalidates its sessions immediately.
 * - Rotating account keys bumps keyEpoch and (optionally) revokes every
 *   other session, so a lost device cannot keep reading old grants.
 */

import { randomBytes, randomUUID, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createAccountStore, emptyAccountState } from './account-store.js';
import { createEmailService } from './email.js';

export { LocalAccountStore, SupabaseAccountStore } from './account-store.js';

const scryptAsync = promisify(scrypt);

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;
const DEVICE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const FINGERPRINT_RE = /^[a-f0-9]{32,128}$/i;
const PUBLIC_KEY_RE = /^[A-Za-z0-9_-]{40,512}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const SCRYPT_N = 16384;

export function cleanAccountEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : '';
}

export function cleanAccountDeviceId(value) {
  const id = String(value ?? '').trim();
  return DEVICE_ID_RE.test(id) ? id : '';
}

export function cleanFingerprint(value) {
  const fp = String(value ?? '').trim().toLowerCase();
  return FINGERPRINT_RE.test(fp) ? fp : '';
}

export function cleanPublicKey(value) {
  const key = String(value ?? '').trim();
  return PUBLIC_KEY_RE.test(key) ? key : '';
}

function cleanLabel(value) {
  return String(value ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

function accountError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function tokenHash(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scryptAsync(String(password), salt, 64, { N: SCRYPT_N });
  return `scrypt:${SCRYPT_N}:${salt.toString('base64')}:${Buffer.from(derived).toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, nText, saltB64, hashB64] = String(stored || '').split(':');
    if (scheme !== 'scrypt') return false;
    const n = Number.parseInt(nText, 10) || SCRYPT_N;
    const expected = Buffer.from(hashB64 || '', 'base64');
    if (!expected.length) return false;
    const derived = Buffer.from(await scryptAsync(String(password), Buffer.from(saltB64, 'base64'), expected.length, { N: n }));
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function validatePassword(password) {
  const value = String(password ?? '');
  if (value.length < 8 || value.length > 256) {
    throw accountError('weak-password', 'Password must be at least 8 characters.');
  }
  return value;
}

// Persistence (LocalAccountStore / SupabaseAccountStore / factory) lives
// in src/account-store.js (v15.14) and is re-exported above. The stores
// mutate the shared state object IN PLACE — replacing it used to detach
// the object this service closes over, losing every write made after a
// restart that loaded an existing accounts.json.

/**
 * Supabase Auth REST verifier. Only credential checking is delegated;
 * Hush sessions/devices remain in Hush's own store so revocation is
 * immediate and uniform across backends.
 */
export class SupabaseAuthVerifier {
  constructor({ env = process.env, fetchImpl } = {}) {
    this.baseUrl = String(env.SUPABASE_URL || '').trim().replace(/\/+$/g, '');
    this.publishableKey = String(
      env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || env.SUPABASE_ANON_PUBLISHABLE_KEY || ''
    ).trim();
    // Server-only secret (service role). Used ONLY for the Admin API
    // password update during a Hush-issued reset — never sent to clients.
    this.secretKey = String(env.SUPABASE_SECRET_KEY || '').trim();
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  get configured() {
    return Boolean(this.baseUrl && this.publishableKey && typeof this.fetchImpl === 'function');
  }

  async #call(route, body) {
    const res = await this.fetchImpl(`${this.baseUrl}/auth/v1/${route}`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      // v15.23 review: bound every upstream auth call so a hung Supabase
      // endpoint cannot pin a sign-in request forever.
      signal: AbortSignal.timeout(10_000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = String(data?.msg || data?.message || data?.error_description || '');
      if (/already.*registered|already exists/i.test(message)) {
        throw accountError('email-in-use', 'An account with this email already exists.');
      }
      if (/invalid login credentials/i.test(message)) {
        throw accountError('invalid-credentials', 'Email or password is incorrect.');
      }
      if (/email not confirmed/i.test(message)) {
        throw accountError('email-not-confirmed', 'Confirm your email before signing in.');
      }
      if (/email address .* is invalid|invalid email/i.test(message)) {
        throw accountError('invalid-email', 'This email address cannot be used.');
      }
      if (/rate limit/i.test(message) || res.status === 429) {
        throw accountError('auth-rate-limited', 'Too many attempts — wait a moment and try again.');
      }
      throw accountError('auth-upstream', 'Authentication service is unavailable. Try again shortly.');
    }
    return data;
  }

  async signUp(email, password) {
    const data = await this.#call('signup', { email, password });
    const user = data?.user || data || {};
    // Supabase returns a user WITHOUT a session when the project
    // requires email confirmation. Hush must not issue its own session
    // in that case — the caller surfaces "confirm your email" instead.
    const confirmed = Boolean(data?.access_token || data?.session?.access_token);
    return { userId: String(user.id || '') || null, confirmed };
  }

  async signIn(email, password) {
    const data = await this.#call('token?grant_type=password', { email, password });
    const user = data?.user || {};
    return { userId: String(user.id || '') || null };
  }

  /** Supabase-native recovery mail (its SMTP is usually Resend, set in
   *  the Supabase Dashboard). Used when no Admin secret is available. */
  async requestPasswordRecovery(email, redirectTo = '') {
    await this.#call('recover', redirectTo ? { email, redirect_to: redirectTo } : { email });
    return true;
  }

  async resendConfirmation(email) {
    await this.#call('resend', { type: 'signup', email });
    return true;
  }

  /**
   * Set a user's password via the Admin API (secret key). Called only
   * after a single-use Hush reset token validated. The raw password is
   * sent once over TLS to Supabase and never stored or logged here.
   */
  async adminUpdatePassword(userId, password) {
    await this.#adminCall('PUT', userId, { password });
    return true;
  }

  /** Admin-API email change (secret key required). */
  async adminUpdateEmail(userId, email) {
    await this.#adminCall('PUT', userId, { email, email_confirm: true });
    return true;
  }

  /** Admin-API permanent user deletion (secret key required). */
  async adminDeleteUser(userId) {
    await this.#adminCall('DELETE', userId, null);
    return true;
  }

  async #adminCall(method, userId, body) {
    if (!this.baseUrl || !this.secretKey || !userId) {
      throw accountError('auth-upstream', 'Authentication service is unavailable. Try again shortly.');
    }
    const res = await this.fetchImpl(`${this.baseUrl}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method,
      headers: {
        apikey: this.secretKey,
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000)
    });
    if (!res.ok) {
      if (res.status === 429) {
        throw accountError('auth-rate-limited', 'Too many attempts — wait a moment and try again.');
      }
      throw accountError('auth-upstream', 'Authentication service is unavailable. Try again shortly.');
    }
    return true;
  }
}

export function createAccountService({
  dataDir,
  env = process.env,
  fetchImpl,
  log = console,
  metrics = null,
  emailService: injectedEmailService,
  accountStoreClient
} = {}) {
  const verifier = new SupabaseAuthVerifier({ env, fetchImpl });
  const useSupabase = verifier.configured;
  const mailer = injectedEmailService || createEmailService({ env, fetchImpl, log });
  // Shared state object: stores mutate its fields in place (see
  // account-store.js), so this reference stays live across init().
  const state = emptyAccountState();
  const store = createAccountStore({ dataDir, env, client: accountStoreClient, log, state });
  if (!state.emailTokens || typeof state.emailTokens !== 'object') state.emailTokens = {};

  function record(event, fields = {}) {
    try { metrics?.record?.(event, fields); } catch { /* metrics must never break auth */ }
  }

  function publicAccount(account) {
    return {
      id: account.id,
      email: account.email,
      keyEpoch: account.keyEpoch || 1,
      createdAt: account.createdAt,
      emailVerified: Boolean(account.emailVerifiedAt)
    };
  }

  function publicDevice(device) {
    if (!device) return null;
    return {
      deviceId: device.deviceId,
      fingerprint: device.fingerprint || '',
      publicKey: device.publicKey || '',
      label: device.label || '',
      accountId: device.accountId || null,
      guest: !device.accountId,
      revoked: Boolean(device.revokedAt),
      firstSeenAt: device.firstSeenAt,
      lastSeenAt: device.lastSeenAt
    };
  }

  function upsertDevice({ accountId, deviceId, fingerprint, publicKey, label }) {
    if (!deviceId) return null;
    const existing = state.devices[deviceId] || {};
    // v15.24 review: deviceId is client-chosen on the register/login paths,
    // so a caller must never rebind ANOTHER account's device record (or
    // resurrect a revoked one, or replace its key) just by presenting the
    // deviceId with their own credentials. When the stored account differs
    // from the caller's, the stored binding, key and revocation win; only
    // lastSeenAt moves. Same-account re-login keeps the old behavior
    // (key rotation + un-revoke via a real sign-in).
    const conflict = Boolean(existing.accountId && accountId && existing.accountId !== accountId);
    const device = {
      ...existing,
      deviceId,
      accountId: conflict ? existing.accountId : (accountId || existing.accountId || null),
      fingerprint: conflict ? (existing.fingerprint || '') : (fingerprint || existing.fingerprint || ''),
      // A re-registered key replaces the old one — that is the manual
      // rotation path for a single device (same-account sign-in only).
      publicKey: conflict ? (existing.publicKey || '') : (publicKey || existing.publicKey || ''),
      label: conflict ? (existing.label || 'Hush device') : (label || existing.label || 'Hush device'),
      revokedAt: conflict ? (existing.revokedAt || null) : null,
      firstSeenAt: existing.firstSeenAt || Date.now(),
      lastSeenAt: Date.now()
    };
    state.devices[deviceId] = device;
    return device;
  }

  async function issueSession(account, device) {
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    state.sessions[tokenHash(token)] = {
      accountId: account.id,
      deviceId: device?.deviceId || '',
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      revokedAt: null
    };
    await store.save();
    return token;
  }

  function findAccountByEmail(email) {
    const id = state.accountsByEmail[email];
    return id ? state.accounts[id] : null;
  }

  /* -------- Email tokens: verify + password reset (v15.14) --------
   * Raw tokens exist only in the outgoing email link. At rest: SHA-256
   * hash, purpose, expiry, single-use. Issuing a new token for a
   * purpose invalidates every earlier unused one for that account. */

  function cleanBaseUrl(value) {
    const base = String(value || env.HUSH_PUBLIC_BASE_URL || '').trim().replace(/\/+$/g, '');
    return /^https?:\/\/[^\s"'<>]+$/i.test(base) ? base : '';
  }

  async function issueEmailToken(account, purpose, ttlMs) {
    const now = Date.now();
    for (const [hash, record] of Object.entries(state.emailTokens)) {
      if (record.accountId === account.id && record.purpose === purpose && !record.usedAt) {
        delete state.emailTokens[hash];
      }
    }
    const raw = randomBytes(32).toString('base64url');
    state.emailTokens[tokenHash(raw)] = {
      accountId: account.id,
      email: account.email,
      purpose,
      createdAt: now,
      expiresAt: now + ttlMs,
      usedAt: null
    };
    await store.save();
    return raw;
  }

  function tokenLink(baseUrl, param, raw) {
    const base = cleanBaseUrl(baseUrl);
    return base ? `${base}/?${param}=${raw}` : `/?${param}=${raw}`;
  }

  async function sendVerification(account, baseUrl) {
    const raw = await issueEmailToken(account, 'verify', VERIFY_TOKEN_TTL_MS);
    // Fire-and-forget semantics: the mailer already degrades quietly
    // (skipped when unconfigured, upstream errors logged by status).
    await mailer.sendVerificationEmail({ email: account.email, link: tokenLink(baseUrl, 'verifyToken', raw) });
    record('account.verify.sent', { backend: useSupabase ? 'supabase' : 'local' });
  }

  function consumeEmailToken(rawToken, purpose) {
    const raw = String(rawToken || '').trim();
    if (!raw || raw.length > 512) throw accountError('invalid-token', 'This link is invalid or has expired.');
    const hash = tokenHash(raw);
    const recordEntry = state.emailTokens[hash];
    if (!recordEntry || recordEntry.purpose !== purpose || recordEntry.usedAt || recordEntry.expiresAt <= Date.now()) {
      throw accountError('invalid-token', 'This link is invalid or has expired.');
    }
    return { hash, recordEntry };
  }

  function dropAccountTokens(accountId, { exceptHash = '' } = {}) {
    for (const [hash, recordEntry] of Object.entries(state.emailTokens)) {
      if (recordEntry.accountId === accountId && hash !== exceptHash && !recordEntry.usedAt) {
        delete state.emailTokens[hash];
      }
    }
  }

  async function register({ email: rawEmail, password, deviceId: rawDeviceId, fingerprint, publicKey, deviceLabel, baseUrl } = {}) {
    const email = cleanAccountEmail(rawEmail);
    if (!email) throw accountError('invalid-email', 'Enter a valid email address.');
    const cleanPassword = validatePassword(password);
    const deviceId = cleanAccountDeviceId(rawDeviceId);
    if (findAccountByEmail(email)) {
      throw accountError('email-in-use', 'An account with this email already exists.');
    }

    let passwordHash = '';
    let externalId = null;
    if (useSupabase) {
      const result = await verifier.signUp(email, cleanPassword);
      if (!result.confirmed) {
        // Project requires inbox confirmation: no Hush session/profile
        // until the user confirms and signs in (login creates it then).
        throw accountError('email-not-confirmed', 'Confirm your email before signing in.');
      }
      externalId = result.userId;
    } else {
      passwordHash = await hashPassword(cleanPassword);
    }

    const account = {
      id: externalId || randomUUID(),
      email,
      passwordHash,
      external: useSupabase ? 'supabase' : 'local',
      keyEpoch: 1,
      createdAt: Date.now(),
      // Local backend: proven only by clicking the mailed link.
      // Supabase backend: its own confirmation flow owns this flag.
      emailVerifiedAt: useSupabase ? Date.now() : null
    };
    state.accounts[account.id] = account;
    state.accountsByEmail[email] = account.id;
    const device = upsertDevice({
      accountId: account.id,
      deviceId,
      fingerprint: cleanFingerprint(fingerprint),
      publicKey: cleanPublicKey(publicKey),
      label: cleanLabel(deviceLabel)
    });
    if (!useSupabase) {
      // Verification mail goes out, but a missing RESEND_API_KEY (or a
      // Resend outage) never blocks registration — the account simply
      // stays unverified until mail is configured and re-requested.
      try { await sendVerification(account, baseUrl); } catch { /* mailer degrades quietly */ }
    }
    const token = await issueSession(account, device);
    record('account.registered', { backend: useSupabase ? 'supabase' : 'local' });
    return { token, account: publicAccount(account), device: publicDevice(device) };
  }

  async function login({ email: rawEmail, password, deviceId: rawDeviceId, fingerprint, publicKey, deviceLabel } = {}) {
    const email = cleanAccountEmail(rawEmail);
    const cleanPassword = String(password ?? '');
    const account = email ? findAccountByEmail(email) : null;

    if (useSupabase) {
      // Supabase is the authority; a local profile row may not exist yet
      // on this instance (ephemeral storage), so create it on the fly.
      if (account?.disabledAt) {
        record('account.login', { code: 'account-disabled', backend: 'supabase' });
        throw accountError('account-disabled', 'This account has been disabled by the site administrator.');
      }
      try {
        const { userId } = await verifier.signIn(email, cleanPassword);
        const profile = account || {
          id: userId || randomUUID(),
          email,
          passwordHash: '',
          external: 'supabase',
          keyEpoch: 1,
          createdAt: Date.now(),
          emailVerifiedAt: Date.now()
        };
        if (!account) {
          state.accounts[profile.id] = profile;
          state.accountsByEmail[email] = profile.id;
        }
        const device = upsertDevice({
          accountId: profile.id,
          deviceId: cleanAccountDeviceId(rawDeviceId),
          fingerprint: cleanFingerprint(fingerprint),
          publicKey: cleanPublicKey(publicKey),
          label: cleanLabel(deviceLabel)
        });
        const token = await issueSession(profile, device);
        record('account.login', { code: 'ok', backend: 'supabase' });
        return { token, account: publicAccount(profile), device: publicDevice(device) };
      } catch (error) {
        record('account.login', { code: error?.code || 'failed', backend: 'supabase' });
        throw error;
      }
    }

    const ok = Boolean(account?.passwordHash) && await verifyPassword(cleanPassword, account.passwordHash);
    if (!ok && !account?.passwordHash) {
      // Unknown account (or a profile without a local hash): burn the
      // same scrypt work a real check costs so response timing does
      // not reveal which emails have accounts.
      await hashPassword(cleanPassword).catch(() => {});
    }
    if (!ok) {
      record('account.login', { code: 'invalid-credentials', backend: 'local' });
      throw accountError('invalid-credentials', 'Email or password is incorrect.');
    }
    if (account.disabledAt) {
      record('account.login', { code: 'account-disabled', backend: 'local' });
      throw accountError('account-disabled', 'This account has been disabled by the site administrator.');
    }
    const device = upsertDevice({
      accountId: account.id,
      deviceId: cleanAccountDeviceId(rawDeviceId),
      fingerprint: cleanFingerprint(fingerprint),
      publicKey: cleanPublicKey(publicKey),
      label: cleanLabel(deviceLabel)
    });
    if (deviceIdWasRevoked(device)) { /* upsert cleared it; re-login re-registers */ }
    const token = await issueSession(account, device);
    record('account.login', { code: 'ok', backend: 'local' });
    return { token, account: publicAccount(account), device: publicDevice(device) };
  }

  function deviceIdWasRevoked() { return false; }

  /**
   * Password reset request. ALWAYS resolves { ok: true } so the HTTP
   * layer can answer identically whether or not the email has an
   * account (no enumeration). Side effects happen only for real
   * accounts: a reset token is issued and mailed (Resend), or in
   * Supabase mode without an Admin secret, Supabase's recovery mail
   * is triggered (delivered via the Resend SMTP configured there).
   */
  async function requestPasswordReset(rawEmail, { baseUrl } = {}) {
    const email = cleanAccountEmail(rawEmail);
    if (!email) return { ok: true };
    const account = findAccountByEmail(email);
    record('account.reset.requested', { backend: useSupabase ? 'supabase' : 'local' });
    if (!account) return { ok: true };
    try {
      if (useSupabase && !verifier.secretKey) {
        const redirect = cleanBaseUrl(baseUrl);
        await verifier.requestPasswordRecovery(email, redirect || undefined);
      } else {
        const raw = await issueEmailToken(account, 'reset', RESET_TOKEN_TTL_MS);
        await mailer.sendPasswordResetEmail({
          email: account.email,
          link: tokenLink(baseUrl, 'resetToken', raw)
        });
      }
    } catch { /* generic response either way; failures stay server-side */ }
    return { ok: true };
  }

  /**
   * Complete a reset: validate the single-use token, set the new
   * password (scrypt locally / Supabase Admin API remotely), consume
   * the token, drop the account's other pending tokens, and revoke
   * EVERY session — a reset means the old credential may be compromised.
   */
  async function resetPassword({ token, password } = {}) {
    const cleanPassword = validatePassword(password);
    const { hash, recordEntry } = consumeEmailToken(token, 'reset');
    const account = state.accounts[recordEntry.accountId];
    if (!account) throw accountError('invalid-token', 'This link is invalid or has expired.');
    if (useSupabase) {
      await verifier.adminUpdatePassword(account.id, cleanPassword);
    } else {
      account.passwordHash = await hashPassword(cleanPassword);
    }
    recordEntry.usedAt = Date.now();
    dropAccountTokens(account.id, { exceptHash: hash });
    const now = Date.now();
    for (const session of Object.values(state.sessions)) {
      if (session.accountId === account.id && !session.revokedAt) session.revokedAt = now;
    }
    await store.save();
    record('account.reset.completed', { backend: useSupabase ? 'supabase' : 'local' });
    return { ok: true };
  }

  /** Consume a verification token (local backend). */
  async function verifyEmail({ token } = {}) {
    const { hash, recordEntry } = consumeEmailToken(token, 'verify');
    const account = state.accounts[recordEntry.accountId];
    if (!account) throw accountError('invalid-token', 'This link is invalid or has expired.');
    account.emailVerifiedAt = Date.now();
    recordEntry.usedAt = Date.now();
    dropAccountTokens(account.id, { exceptHash: hash });
    await store.save();
    record('account.verify.completed', {});
    return { ok: true, account: publicAccount(account) };
  }

  /** Resend the verification mail. Generic-ok like the reset request. */
  async function requestVerification(rawEmail, { baseUrl } = {}) {
    const email = cleanAccountEmail(rawEmail);
    if (!email) return { ok: true };
    const account = findAccountByEmail(email);
    if (!account || account.emailVerifiedAt) return { ok: true };
    try {
      if (useSupabase) {
        await verifier.resendConfirmation(email);
      } else {
        await sendVerification(account, baseUrl);
      }
    } catch { /* generic response either way */ }
    return { ok: true };
  }

  async function logout(token) {
    const session = state.sessions[tokenHash(token)];
    if (session && !session.revokedAt) {
      session.revokedAt = Date.now();
      await store.save();
    }
    record('account.logout', {});
    return true;
  }

  async function validateSession(token, { deviceId = '' } = {}) {
    if (!token) return null;
    const session = state.sessions[tokenHash(token)];
    if (!session || session.revokedAt || session.expiresAt <= Date.now()) return null;
    const account = state.accounts[session.accountId];
    if (!account || account.disabledAt) return null;
    const wanted = cleanAccountDeviceId(deviceId);
    // A revoked device kills its sessions even if the token row somehow
    // survived (defense in depth — revokeDevice also stamps sessions).
    if (session.deviceId) {
      const device = state.devices[session.deviceId];
      if (device?.revokedAt) return null;
      if (wanted && wanted !== session.deviceId && device) return null;
    }
    const device = session.deviceId ? state.devices[session.deviceId] : null;
    if (device && !device.revokedAt) {
      // Memory-only here: persisting on every validated request would
      // turn each authenticated call into a disk write (and race test
      // teardowns). lastSeenAt is flushed by the next real mutation.
      device.lastSeenAt = Date.now();
    }
    return { account: publicAccount(account), device: publicDevice(device), sessionDeviceId: session.deviceId || '' };
  }

  async function listDevices(accountId) {
    return Object.values(state.devices)
      .filter((device) => device.accountId === accountId)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
      .map(publicDevice);
  }

  async function revokeDevice(accountId, rawDeviceId) {
    const deviceId = cleanAccountDeviceId(rawDeviceId);
    const device = deviceId ? state.devices[deviceId] : null;
    if (!device || device.accountId !== accountId) {
      throw accountError('device-not-found', 'That device is not on this account.');
    }
    const now = Date.now();
    device.revokedAt = now;
    for (const session of Object.values(state.sessions)) {
      if (session.deviceId === deviceId && !session.revokedAt) session.revokedAt = now;
    }
    await store.save();
    record('account.device.revoked', {});
    return publicDevice(device);
  }

  async function rotateAccountKeys(accountId, { exceptToken = '', revokeOtherDevices = true } = {}) {
    const account = state.accounts[accountId];
    if (!account) throw accountError('account-not-found', 'Account not found.');
    account.keyEpoch = (account.keyEpoch || 1) + 1;
    const keepHash = exceptToken ? tokenHash(exceptToken) : '';
    const fingerprints = [];
    for (const device of Object.values(state.devices)) {
      if (device.accountId === accountId && device.fingerprint) fingerprints.push(device.fingerprint);
    }
    const now = Date.now();
    for (const [hash, session] of Object.entries(state.sessions)) {
      if (session.accountId !== accountId || session.revokedAt) continue;
      if (revokeOtherDevices && hash !== keepHash) session.revokedAt = now;
    }
    await store.save();
    record('account.keys.rotated', {});
    return { keyEpoch: account.keyEpoch, fingerprints };
  }

  async function registerGuestDeviceKey({ deviceId: rawDeviceId, fingerprint, publicKey, label } = {}) {
    const deviceId = cleanAccountDeviceId(rawDeviceId);
    const fp = cleanFingerprint(fingerprint);
    const key = cleanPublicKey(publicKey);
    if (!deviceId || !fp || !key) {
      throw accountError('invalid-device-key', 'A device id, fingerprint and public key are required.');
    }
    // v15.23 review: the guest path is unauthenticated, so it must never
    // overwrite the key/fingerprint of a device that belongs to an
    // account, and never resurrect a revoked device (upsertDevice clears
    // revokedAt). Those rotations require a real sign-in.
    const existingDevice = state.devices[deviceId];
    if (existingDevice && (existingDevice.accountId || existingDevice.revokedAt)) {
      throw accountError('device-key-conflict', 'This device is already registered. Sign in to update its key.');
    }
    // v15.24 review: the fingerprint is the lookup key for guest keys and
    // getDeviceKey() prefers guestKeys — registering a victim's fingerprint
    // under an attacker's deviceId silently hijacked their key slot.
    const fpOwner = state.guestKeys[fp];
    if (fpOwner && fpOwner.deviceId !== deviceId) {
      throw accountError('device-key-conflict', 'This device key is already registered to another device.');
    }
    const fpDevice = Object.values(state.devices).find((entry) => entry.fingerprint === fp);
    if (fpDevice && fpDevice.deviceId !== deviceId && (fpDevice.accountId || fpDevice.revokedAt)) {
      throw accountError('device-key-conflict', 'This device key is already registered to another device.');
    }
    const recordEntry = {
      deviceId,
      fingerprint: fp,
      publicKey: key,
      label: cleanLabel(label) || 'Hush device',
      updatedAt: Date.now()
    };
    state.guestKeys[fp] = recordEntry;
    const device = upsertDevice({ deviceId, fingerprint: fp, publicKey: key, label: recordEntry.label });
    await store.save();
    record('devicekey.registered', { guest: true });
    return publicDevice(device);
  }

  async function getDeviceKey(rawFingerprint) {
    const fp = cleanFingerprint(rawFingerprint);
    if (!fp) return null;
    if (state.guestKeys[fp]) return { ...state.guestKeys[fp] };
    const device = Object.values(state.devices).find((entry) => entry.fingerprint === fp && !entry.revokedAt);
    return device ? publicDevice(device) : null;
  }

  /* -------- Site-admin operations (v15.16, src/admin.js) --------
   *-reachable ONLY through the key-encrypted admin panel (local session or
   * server-to-server peer key). Never from public account routes. */

  function requireAdminAccount(accountId) {
    const account = state.accounts[String(accountId || '')];
    if (!account) throw accountError('account-not-found', 'Account not found.');
    return account;
  }

  function revokeAllAccountSessions(accountId) {
    const now = Date.now();
    let revoked = 0;
    for (const session of Object.values(state.sessions)) {
      if (session.accountId === accountId && !session.revokedAt) {
        session.revokedAt = now;
        revoked += 1;
      }
    }
    return revoked;
  }

  function adminAccountView(account) {
    const devices = Object.values(state.devices)
      .filter((d) => d.accountId === account.id)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    const activeSessions = Object.values(state.sessions)
      .filter((s) => s.accountId === account.id && !s.revokedAt && s.expiresAt > Date.now()).length;
    return {
      ...publicAccount(account),
      external: account.external || (useSupabase ? 'supabase' : 'local'),
      emailVerifiedAt: account.emailVerifiedAt || null,
      disabled: Boolean(account.disabledAt),
      disabledAt: account.disabledAt || null,
      deviceCount: devices.length,
      devices: devices.map(publicDevice),
      activeSessions,
      lastSeenAt: devices.reduce((max, d) => Math.max(max, d.lastSeenAt || 0), 0) || null
    };
  }

  async function adminListAccounts({ query = '', limit = 500 } = {}) {
    const needle = String(query || '').trim().toLowerCase();
    const cap = Math.min(1000, Math.max(1, Math.trunc(Number(limit) || 500)));
    return Object.values(state.accounts)
      .filter((a) => !needle || String(a.email || '').includes(needle) || String(a.id || '').includes(needle))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, cap)
      .map(adminAccountView);
  }

  async function adminSetAccountDisabled(accountId, disabled) {
    const account = requireAdminAccount(accountId);
    account.disabledAt = disabled ? Date.now() : null;
    let revoked = 0;
    if (disabled) revoked = revokeAllAccountSessions(account.id);
    await store.save();
    record('account.admin.disabled', { disabled: Boolean(disabled), revoked });
    return { account: adminAccountView(account), revokedSessions: revoked };
  }

  async function adminRevokeAccountSessions(accountId) {
    const account = requireAdminAccount(accountId);
    const revoked = revokeAllAccountSessions(account.id);
    await store.save();
    record('account.admin.sessions-revoked', { revoked });
    return { account: adminAccountView(account), revokedSessions: revoked };
  }

  async function adminSetAccountVerified(accountId, verified) {
    const account = requireAdminAccount(accountId);
    account.emailVerifiedAt = verified ? (account.emailVerifiedAt || Date.now()) : null;
    await store.save();
    record('account.admin.verified', { verified: Boolean(verified) });
    return { account: adminAccountView(account) };
  }

  async function adminResetAccountPassword(accountId, password) {
    const account = requireAdminAccount(accountId);
    const cleanPassword = validatePassword(password);
    if (useSupabase) {
      if (!verifier.secretKey) {
        throw accountError('admin-secret-required', 'Setting SUPABASE_SECRET_KEY is required to reset passwords in Supabase mode.');
      }
      await verifier.adminUpdatePassword(account.id, cleanPassword);
    } else {
      account.passwordHash = await hashPassword(cleanPassword);
    }
    dropAccountTokens(account.id);
    const revoked = revokeAllAccountSessions(account.id);
    await store.save();
    record('account.admin.password-reset', { revoked });
    return { account: adminAccountView(account), revokedSessions: revoked };
  }

  async function adminChangeAccountEmail(accountId, rawEmail) {
    const account = requireAdminAccount(accountId);
    const email = cleanAccountEmail(rawEmail);
    if (!email) throw accountError('invalid-email', 'Enter a valid email address.');
    const existing = findAccountByEmail(email);
    if (existing && existing.id !== account.id) {
      throw accountError('email-in-use', 'An account with this email already exists.');
    }
    if (useSupabase) {
      if (!verifier.secretKey) {
        throw accountError('admin-secret-required', 'Setting SUPABASE_SECRET_KEY is required to change emails in Supabase mode.');
      }
      await verifier.adminUpdateEmail(account.id, email);
    }
    delete state.accountsByEmail[account.email];
    account.email = email;
    state.accountsByEmail[email] = account.id;
    for (const entry of Object.values(state.emailTokens)) {
      if (entry.accountId === account.id) entry.email = email;
    }
    await store.save();
    record('account.admin.email-changed', {});
    return { account: adminAccountView(account) };
  }

  const PROFILE_PICTURE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];

  async function adminDeleteAccount(accountId, { uploadsDir } = {}) {
    const account = requireAdminAccount(accountId);
    const deviceIds = Object.values(state.devices)
      .filter((d) => d.accountId === account.id)
      .map((d) => d.deviceId)
      .filter(Boolean);
    if (useSupabase) {
      if (!verifier.secretKey) {
        throw accountError('admin-secret-required', 'Setting SUPABASE_SECRET_KEY is required to permanently delete a Supabase account.');
      }
      await verifier.adminDeleteUser(account.id);
    }
    // Profile pictures are per-device files — remove them with the account.
    if (uploadsDir && deviceIds.length) {
      for (const deviceId of deviceIds) {
        for (const ext of PROFILE_PICTURE_EXTENSIONS) {
          try { await fs.unlink(path.join(uploadsDir, 'profiles', `${deviceId}${ext}`)); } catch { /* already gone */ }
        }
      }
    }
    const deviceSet = new Set(deviceIds);
    for (const [hash, session] of Object.entries(state.sessions)) {
      if (session.accountId === account.id) delete state.sessions[hash];
    }
    for (const deviceId of deviceIds) delete state.devices[deviceId];
    for (const [fp, entry] of Object.entries(state.guestKeys)) {
      if (entry?.deviceId && deviceSet.has(entry.deviceId)) delete state.guestKeys[fp];
    }
    for (const [hash, entry] of Object.entries(state.emailTokens)) {
      if (entry.accountId === account.id) delete state.emailTokens[hash];
    }
    delete state.accountsByEmail[account.email];
    delete state.accounts[account.id];
    await store.save();
    record('account.admin.deleted', { devices: deviceIds.length });
    return { ok: true, id: account.id, email: account.email, removedDevices: deviceIds.length };
  }

  async function adminListDevices() {
    return Object.values(state.devices)
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
      .slice(0, 1000)
      .map(publicDevice);
  }

  async function adminRevokeDeviceAny(rawDeviceId) {
    const deviceId = cleanAccountDeviceId(rawDeviceId);
    const device = deviceId ? state.devices[deviceId] : null;
    if (!device) throw accountError('device-not-found', 'Device not found.');
    const now = Date.now();
    device.revokedAt = now;
    for (const session of Object.values(state.sessions)) {
      if (session.deviceId === deviceId && !session.revokedAt) session.revokedAt = now;
    }
    for (const [fp, entry] of Object.entries(state.guestKeys)) {
      if (entry?.deviceId === deviceId) delete state.guestKeys[fp];
    }
    await store.save();
    record('account.admin.device-revoked', {});
    return publicDevice(device);
  }

  return {
    backend: useSupabase ? 'supabase' : 'local',
    get persistence() { return store.backend || 'local'; },
    emailConfigured: Boolean(mailer.configured),
    init: () => store.init(),
    register,
    login,
    requestPasswordReset,
    resetPassword,
    verifyEmail,
    requestVerification,
    logout,
    validateSession,
    listDevices,
    revokeDevice,
    rotateAccountKeys,
    registerGuestDeviceKey,
    getDeviceKey,
    adminListAccounts,
    adminSetAccountDisabled,
    adminRevokeAccountSessions,
    adminSetAccountVerified,
    adminResetAccountPassword,
    adminChangeAccountEmail,
    adminDeleteAccount,
    adminListDevices,
    adminRevokeDeviceAny,
    // Test/ops introspection only — never exposed over HTTP.
    _state: state
  };
}
