/**
 * Hush account persistence (v15.14).
 *
 * The account service keeps the whole account state (accounts, sessions,
 * devices, guest keys, email tokens) in ONE in-memory object and calls
 * `save()` after every mutation. Two backends implement that contract:
 *
 * - SupabaseAccountStore (preferred when SUPABASE_URL +
 *   SUPABASE_SECRET_KEY are set): mirrors the in-memory state into the
 *   normalized Postgres tables from
 *   supabase/migrations/20261215000000_hush_accounts_persistence.sql
 *   (profiles / sessions / devices / email tokens) using the secret key
 *   server-side with RLS enabled and no public policies. This is what
 *   makes accounts survive Render's ephemeral filesystem: a restart or
 *   redeploy re-loads every account, session, device and pending
 *   verification/reset token from Postgres.
 * - LocalAccountStore: the original data/accounts.json file. Also the
 *   automatic fallback when the Supabase schema has not been applied
 *   yet (PGRST205 / missing column) — Hush warns and keeps working
 *   locally instead of failing to start, exactly like
 *   src/store-store.js and src/supabase-server-store.js.
 *
 * Hard rules inherited from accounts.js: raw session/reset tokens are
 * never stored (only SHA-256 hashes), passwords exist only as scrypt
 * hashes in the local backend (Supabase Auth owns them otherwise), and
 * save failures degrade to a warning rather than breaking auth.
 *
 * BUG FIXED in v15.14: LocalAccountStore.init() used to REPLACE
 * `this.state` with a fresh object while createAccountService held the
 * ORIGINAL reference — so after a restart with an existing
 * accounts.json the service kept mutating a detached empty state and
 * `save()` rewrote the loaded snapshot unchanged: nothing persisted
 * across restarts. Both stores now mutate the shared state object in
 * place (assign its fields, never swap the object itself).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createAdminClient } from '@supabase/server/core';

const PROFILES_TABLE = 'hush_account_profiles';
const SESSIONS_TABLE = 'hush_account_sessions';
const DEVICES_TABLE = 'hush_account_devices';
const TOKENS_TABLE = 'hush_account_email_tokens';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_HASH_RE = /^[a-f0-9]{64}$/i;

export function emptyAccountState() {
  return {
    version: 1,
    accounts: {},
    accountsByEmail: {},
    sessions: {},
    devices: {},
    guestKeys: {},
    emailTokens: {}
  };
}

/** Fill `state` in place (same object identity) from a parsed snapshot. */
function assignState(state, parsed) {
  const base = emptyAccountState();
  for (const key of ['accounts', 'accountsByEmail', 'sessions', 'devices', 'guestKeys', 'emailTokens']) {
    state[key] = parsed && typeof parsed[key] === 'object' && parsed[key] ? parsed[key] : base[key];
  }
  state.version = Number(parsed?.version) || 1;
  return state;
}

const toMs = (value) => {
  if (value == null || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : (Number.isFinite(Number(value)) ? Number(value) : null);
};
const toIso = (value) => {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
};
const uuidOrNull = (value) => (UUID_RE.test(String(value || '')) ? String(value) : null);

function supabaseSchemaError(operation, error) {
  if (!error) return null;
  const wrapped = new Error(`Supabase ${operation} failed: ${error.message}`, { cause: error });
  wrapped.code = error.code || 'supabase-error';
  return wrapped;
}

export class LocalAccountStore {
  constructor({ dataDir, log = console, state } = {}) {
    this.file = dataDir ? path.join(dataDir, 'accounts.json') : null;
    this.log = log;
    this.state = state || emptyAccountState();
    this.backend = 'local';
    // v15.24 review: serialized save chain. Two overlapping saves could
    // rename out of order, letting a stale snapshot overwrite a newer one
    // (resurrecting deleted sessions/tokens on disk).
    this._saveChain = Promise.resolve();
  }

  async init() {
    if (!this.file) return this;
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object') assignState(this.state, parsed);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // v15.23 review: a corrupt (non-ENOENT) file is quarantined, not
        // silently swallowed — otherwise the next save() would overwrite
        // the only copy of the accounts with an empty state.
        const quarantine = `${this.file}.corrupt-${Date.now()}`;
        try { await fs.rename(this.file, quarantine); } catch { /* best effort */ }
        this.log?.warn?.(`accounts file could not be read; quarantined to ${quarantine} (${error?.message || error})`);
      }
      /* first run (ENOENT): empty state */
    }
    return this;
  }

  save() {
    const run = this._saveChain.then(() => this._saveOnce());
    this._saveChain = run.catch(() => {});
    return run;
  }

  async _saveOnce() {
    if (!this.file) return;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      // Unique tmp per save (v15.23): a fixed ".tmp" name collided when
      // two saves overlapped, corrupting the rename.
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.state), 'utf8');
      await fs.rename(tmp, this.file);
    } catch (error) {
      this.log?.warn?.(`accounts save failed: ${error?.message || error}`);
    }
  }
}

export class SupabaseAccountStore {
  constructor({ client, log = console, state } = {}) {
    if (!client) throw new Error('SupabaseAccountStore requires an admin client');
    this.client = client;
    this.log = log;
    this.state = state || emptyAccountState();
    this.backend = 'supabase';
    this._warnedNonUuid = false;
    // Keys loaded at init(); save() deletes rows that vanished from the
    // in-memory state since (v15.23 review: upsert-only sync resurrected
    // deleted sessions/devices after every restart).
    this._knownKeys = null;
    // v15.24 review: serialized saves — overlapping snapshots could
    // re-upsert a row after _syncDeletions removed it.
    this._saveChain = Promise.resolve();
  }

  async init() {
    // Schema probe first: a missing table/column must read as a schema
    // error so the factory can fall back to the local file (see
    // createAccountStore) instead of crashing startup.
    for (const [table, column] of [
      [PROFILES_TABLE, 'user_id'],
      [SESSIONS_TABLE, 'token_hash'],
      [DEVICES_TABLE, 'device_id'],
      // v15.26: probe the signing-key column too — a deployment that has
      // not applied the migration falls back to the local file (with the
      // factory warning) instead of silently failing every device save.
      [DEVICES_TABLE, 'signing_public_key'],
      [TOKENS_TABLE, 'token_hash']
    ]) {
      const { error } = await this.client.from(table).select(column).limit(1);
      const wrapped = supabaseSchemaError(`schema check (${table})`, error);
      if (wrapped) throw wrapped;
    }

    const load = async (table) => {
      const { data, error } = await this.client.from(table).select('*').limit(100000);
      const wrapped = supabaseSchemaError(`load ${table}`, error);
      if (wrapped) throw wrapped;
      return Array.isArray(data) ? data : [];
    };

    const next = emptyAccountState();
    for (const row of await load(PROFILES_TABLE)) {
      const id = String(row.user_id || '');
      if (!UUID_RE.test(id)) continue;
      const email = String(row.email || '').trim().toLowerCase();
      next.accounts[id] = {
        id,
        email,
        passwordHash: String(row.password_hash || ''),
        external: String(row.external || 'supabase'),
        keyEpoch: Math.max(1, Math.trunc(Number(row.key_epoch) || 1)),
        createdAt: toMs(row.created_at) || Date.now(),
        emailVerifiedAt: toMs(row.email_verified_at)
      };
      if (email) next.accountsByEmail[email] = id;
    }
    for (const row of await load(SESSIONS_TABLE)) {
      const hash = String(row.token_hash || '');
      if (!TOKEN_HASH_RE.test(hash)) continue;
      next.sessions[hash] = {
        accountId: String(row.user_id || ''),
        deviceId: String(row.device_id || ''),
        createdAt: toMs(row.created_at) || 0,
        expiresAt: toMs(row.expires_at) || 0,
        revokedAt: toMs(row.revoked_at)
      };
    }
    for (const row of await load(DEVICES_TABLE)) {
      const deviceId = String(row.device_id || '');
      if (!deviceId) continue;
      const device = {
        deviceId,
        accountId: row.user_id ? String(row.user_id) : null,
        fingerprint: String(row.fingerprint || ''),
        publicKey: String(row.public_key || ''),
        signingPublicKey: String(row.signing_public_key || ''),
        label: String(row.label || ''),
        revokedAt: toMs(row.revoked_at),
        firstSeenAt: toMs(row.first_seen_at),
        lastSeenAt: toMs(row.last_seen_at)
      };
      next.devices[deviceId] = device;
      // Guest device keys ride in the same table (user_id null); rebuild
      // the by-fingerprint index the service reads.
      if (!device.accountId && device.fingerprint && device.publicKey) {
        next.guestKeys[device.fingerprint] = {
          deviceId,
          fingerprint: device.fingerprint,
          publicKey: device.publicKey,
          signingPublicKey: device.signingPublicKey || '',
          label: device.label || 'Hush device',
          updatedAt: device.lastSeenAt || Date.now()
        };
      }
    }
    for (const row of await load(TOKENS_TABLE)) {
      const hash = String(row.token_hash || '');
      if (!TOKEN_HASH_RE.test(hash)) continue;
      next.emailTokens[hash] = {
        accountId: row.user_id ? String(row.user_id) : null,
        email: String(row.email || ''),
        purpose: String(row.purpose || ''),
        createdAt: toMs(row.created_at) || 0,
        expiresAt: toMs(row.expires_at) || 0,
        usedAt: toMs(row.used_at)
      };
    }
    assignState(this.state, next);
    this._knownKeys = {
      profiles: new Set(Object.keys(next.accounts)),
      sessions: new Set(Object.keys(next.sessions)),
      devices: new Set(Object.keys(next.devices)),
      tokens: new Set(Object.keys(next.emailTokens))
    };
    return this;
  }

  _rows() {
    const state = this.state;
    const profiles = [];
    const sessions = [];
    const devices = [];
    const tokens = [];
    let skipped = 0;
    for (const account of Object.values(state.accounts || {})) {
      const userId = uuidOrNull(account?.id);
      if (!userId) { skipped += 1; continue; }
      profiles.push({
        user_id: userId,
        email: String(account.email || ''),
        password_hash: String(account.passwordHash || ''),
        external: String(account.external || 'supabase'),
        key_epoch: Math.max(1, Math.trunc(Number(account.keyEpoch) || 1)),
        email_verified_at: toIso(account.emailVerifiedAt),
        created_at: toIso(account.createdAt) || new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    }
    for (const [hash, session] of Object.entries(state.sessions || {})) {
      const userId = uuidOrNull(session?.accountId);
      if (!userId || !TOKEN_HASH_RE.test(hash)) { skipped += 1; continue; }
      sessions.push({
        token_hash: hash,
        user_id: userId,
        device_id: String(session.deviceId || ''),
        created_at: toIso(session.createdAt),
        expires_at: toIso(session.expiresAt),
        revoked_at: toIso(session.revokedAt)
      });
    }
    for (const device of Object.values(state.devices || {})) {
      if (!device?.deviceId) continue;
      devices.push({
        device_id: String(device.deviceId),
        // Guest devices have no account: user_id stays null (local
        // account ids are UUIDs too, so they round-trip fine).
        user_id: uuidOrNull(device.accountId),
        fingerprint: String(device.fingerprint || ''),
        public_key: String(device.publicKey || ''),
        signing_public_key: String(device.signingPublicKey || ''),
        label: String(device.label || ''),
        first_seen_at: toIso(device.firstSeenAt),
        last_seen_at: toIso(device.lastSeenAt),
        revoked_at: toIso(device.revokedAt)
      });
    }
    for (const [hash, token] of Object.entries(state.emailTokens || {})) {
      if (!TOKEN_HASH_RE.test(hash)) { skipped += 1; continue; }
      tokens.push({
        token_hash: hash,
        user_id: uuidOrNull(token.accountId),
        email: String(token.email || ''),
        purpose: String(token.purpose || ''),
        created_at: toIso(token.createdAt),
        expires_at: toIso(token.expiresAt),
        used_at: toIso(token.usedAt)
      });
    }
    if (skipped && !this._warnedNonUuid) {
      this._warnedNonUuid = true;
      logSkipped(this.log, skipped);
    }
    return { profiles, sessions, devices, tokens };
  }

  save() {
    const run = this._saveChain.then(() => this._saveOnce());
    this._saveChain = run.catch(() => {});
    return run;
  }

  async _saveOnce() {
    // Upsert the full snapshot, then delete rows that disappeared from
    // the in-memory state since init() (v15.23 review: upsert-only sync
    // resurrected deleted sessions/devices on every restart). Revocation
    // stays a timestamp, so deletions here are only for rows the service
    // actually removed.
    let rowsByTable;
    try {
      rowsByTable = this._rows();
      const { profiles, sessions, devices, tokens } = rowsByTable;
      for (const [table, rows] of [
        [PROFILES_TABLE, profiles],
        [SESSIONS_TABLE, sessions],
        [DEVICES_TABLE, devices],
        [TOKENS_TABLE, tokens]
      ]) {
        if (!rows.length) continue;
        for (let i = 0; i < rows.length; i += 500) {
          const { error } = await this.client.from(table).upsert(rows.slice(i, i + 500));
          const wrapped = supabaseSchemaError(`save ${table}`, error);
          if (wrapped) throw wrapped;
        }
      }
    } catch (error) {
      this.log?.warn?.(`accounts supabase save failed: ${error?.message || error}`);
      return;
    }
    try {
      await this._syncDeletions(rowsByTable);
    } catch (error) {
      this.log?.warn?.(`accounts supabase deletion sync failed: ${error?.message || error}`);
    }
  }

  async _syncDeletions(rowsByTable) {
    if (!this._knownKeys) return; // only sync rows we actually loaded
    const keyOf = {
      profiles: (row) => row.user_id,
      sessions: (row) => row.token_hash,
      devices: (row) => row.device_id,
      tokens: (row) => row.token_hash
    };
    const columnOf = { profiles: 'user_id', sessions: 'token_hash', devices: 'device_id', tokens: 'token_hash' };
    const tableOf = { profiles: PROFILES_TABLE, sessions: SESSIONS_TABLE, devices: DEVICES_TABLE, tokens: TOKENS_TABLE };
    // Children first: tokens/sessions/devices reference profiles.
    for (const name of ['tokens', 'sessions', 'devices', 'profiles']) {
      const current = new Set((rowsByTable[name] || []).map(keyOf[name]));
      const stale = [...this._knownKeys[name]].filter((key) => !current.has(key));
      if (stale.length) {
        const builder = this.client.from(tableOf[name]);
        // Clients without delete support (e.g. test fakes) skip the sync
        // quietly instead of failing the whole save.
        if (typeof builder?.delete !== 'function') return;
        for (let i = 0; i < stale.length; i += 500) {
          const query = this.client.from(tableOf[name]).delete();
          if (typeof query?.in !== 'function') return;
          const { error } = await query.in(columnOf[name], stale.slice(i, i + 500));
          const wrapped = supabaseSchemaError(`delete ${tableOf[name]}`, error);
          if (wrapped) throw wrapped;
        }
      }
      this._knownKeys[name] = current;
    }
  }
}

function logSkipped(log, count) {
  log?.warn?.(`accounts: skipped ${count} row(s) with non-uuid ids during supabase save`);
}

/**
 * Pick the account store: Supabase when URL + secret key are configured
 * (or a client is injected, as in tests), local file otherwise — and
 * local file again (with a warning) when the Supabase schema is missing.
 */
export function createAccountStore({ dataDir, env = process.env, client, log = console, state } = {}) {
  const shared = state || emptyAccountState();
  const url = String(env?.SUPABASE_URL || '').trim();
  const secretKey = String(env?.SUPABASE_SECRET_KEY || '').trim();
  // v15.24 review: ONE local instance — a fresh store per call dropped the
  // save chain, so overlapping saves raced exactly like the unchained code.
  let localInstance = null;
  const local = () => {
    if (!localInstance) localInstance = new LocalAccountStore({ dataDir, log, state: shared });
    return localInstance;
  };

  if (!client && (!url || !secretKey)) {
    return {
      backend: 'local',
      state: shared,
      init: () => local().init(),
      save: () => local().save()
    };
  }

  const supabase = new SupabaseAccountStore({
    client: client ?? createAdminClient(),
    log,
    state: shared
  });
  let active = supabase;
  return {
    get backend() { return active.backend; },
    state: shared,
    async init() {
      try {
        await supabase.init();
        return this;
      } catch (error) {
        const code = error?.cause?.code || error?.code || '';
        const schemaMissing = code === 'PGRST205' || code === '42703' || /schema|column/i.test(error?.message || '');
        if (!schemaMissing) throw error;
        log?.warn?.(
          'Supabase account storage is not enabled because its schema is missing. ' +
          'Hush will continue with the local accounts file. Apply ' +
          'supabase/migrations/20261215000000_hush_accounts_persistence.sql in the Supabase SQL Editor, ' +
          'then restart Hush to enable cloud account storage.'
        );
        active = local();
        await active.init();
        return this;
      }
    },
    save: () => active.save()
  };
}
