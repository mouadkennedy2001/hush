/**
 * Hush secret vault (v15.25): on-device secrets in IndexedDB.
 *
 * The account session token, the raw E2EE group keys and the device
 * identity key used to live in localStorage, where any same-origin
 * script (or an extension with storage access, or a shoulder-surfed
 * DevTools dump) could copy them verbatim. They now live in an
 * IndexedDB database (`hush-secrets`) behind a small in-memory cache:
 *
 * - Writes update the cache synchronously and persist to IndexedDB
 *   through a serialized write chain, so existing synchronous readers
 *   (loadServerKey, getAccountToken) keep working unchanged.
 * - On first use, legacy localStorage entries (`hush:account-token`,
 *   `hush:e2ee:*`) are migrated into IndexedDB and only removed from
 *   localStorage after the IndexedDB write succeeds. If IndexedDB is
 *   unavailable the legacy entries are kept (never destroyed) and
 *   served read-only for the page lifetime.
 *
 * Honest limits: IndexedDB is still same-origin script-readable, so
 * this is not a boundary against XSS in our own pages. It removes
 * secrets from the trivially-dumped localStorage surface and lets the
 * device private key be stored as a non-exportable CryptoKey object
 * (see device-keys.js) instead of an exportable JWK string.
 */

const DB_NAME = 'hush-secrets';
const STORE_NAME = 'secrets';
const DB_VERSION = 1;

export const ACCOUNT_TOKEN_SECRET = 'account-token';
const LEGACY_TOKEN_KEY = 'hush:account-token';
const E2EE_PREFIX = 'hush:e2ee:';

const cache = new Map();
let dbPromise = null;
let initPromise = null;
let writeChain = Promise.resolve();
let idbAvailable = false;

function legacyStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function legacyGet(key) {
  try {
    const storage = legacyStorage();
    if (!storage) return null;
    const value = storage.getItem(key);
    return value == null ? null : value;
  } catch { return null; }
}

function legacyRemove(key) {
  try { legacyStorage()?.removeItem(key); } catch { /* ignore */ }
}

function legacyKeys() {
  try {
    const storage = legacyStorage();
    return storage ? Object.keys(storage) : [];
  } catch { return []; }
}

function legacyKeyFor(secretKey) {
  return secretKey === ACCOUNT_TOKEN_SECRET ? LEGACY_TOKEN_KEY : secretKey;
}

/** Legacy localStorage value for a migrated secret key, if any. */
export function legacyFallback(secretKey) {
  if (secretKey !== ACCOUNT_TOKEN_SECRET && !secretKey.startsWith(E2EE_PREFIX)) return undefined;
  const value = legacyGet(legacyKeyFor(secretKey));
  return value == null ? undefined : value;
}

/**
 * Synchronous read: the in-memory cache first, then the legacy
 * localStorage slot (pre-migration first load). Returns undefined
 * when the secret is absent.
 */
export function peekSecret(secretKey) {
  if (cache.has(secretKey)) return cache.get(secretKey);
  return legacyFallback(secretKey);
}

function queueWrite(operation) {
  const run = writeChain.then(operation, operation);
  writeChain = run.then(() => undefined, () => undefined);
  return run.then(() => true, () => false);
}

/** Set a secret synchronously in cache; persist in the background. */
export function setSecret(secretKey, value) {
  cache.set(secretKey, value);
  queueWrite(() => idbPut(secretKey, value));
}

/** Set a secret and resolve true once the IndexedDB write landed. */
export async function putSecret(secretKey, value) {
  cache.set(secretKey, value);
  return queueWrite(() => idbPut(secretKey, value));
}

/** Delete a secret from cache, IndexedDB and its legacy slot. */
export function deleteSecret(secretKey) {
  cache.delete(secretKey);
  legacyRemove(legacyKeyFor(secretKey));
  return queueWrite(() => idbDelete(secretKey));
}

/** Remove every secret whose key starts with `prefix` (all stores). */
export async function clearSecretsByPrefix(prefix) {
  let removed = 0;
  for (const key of [...cache.keys()]) {
    if (key.startsWith(prefix)) { cache.delete(key); removed += 1; }
  }
  for (const key of legacyKeys()) {
    if (key.startsWith(prefix)) { legacyRemove(key); removed += 1; }
  }
  await queueWrite(async () => {
    const keys = await idbKeys();
    for (const key of keys) {
      if (key.startsWith(prefix)) await idbDelete(key);
    }
  });
  return removed;
}

/** Resolves when every queued IndexedDB write has settled. */
export function flushSecretWrites() {
  return writeChain;
}

/** True after initSecretVault() found a working IndexedDB. */
export function isSecretVaultPersistent() {
  return idbAvailable;
}

/* ---------------- IndexedDB plumbing ---------------- */

function openDb() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('indexeddb-unavailable'));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        dbPromise = null;
        reject(request.error || new Error('secret-vault-open-failed'));
      };
      request.onblocked = () => {
        dbPromise = null;
        reject(new Error('secret-vault-blocked'));
      };
    });
  }
  return dbPromise;
}

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('secret-vault-request-failed'));
  });
}

async function idbGetAllEntries() {
  const db = await openDb();
  const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
  const [keys, values] = await Promise.all([
    idbRequest(store.getAllKeys()),
    idbRequest(store.getAll())
  ]);
  return keys.map((key, index) => [key, values[index]]);
}

async function idbKeys() {
  const db = await openDb();
  const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
  return idbRequest(store.getAllKeys());
}

async function idbGet(key) {
  const db = await openDb();
  const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
  return idbRequest(store.get(key));
}

/**
 * Read one secret straight from IndexedDB (bypassing the cache).
 * Used to verify engine round-trips (e.g. CryptoKey structured
 * clones) before any legacy copy is destroyed.
 */
export async function readStoredSecret(secretKey) {
  try {
    return await idbGet(secretKey);
  } catch {
    return undefined;
  }
}

async function idbPut(key, value) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('secret-vault-write-failed'));
    transaction.onabort = () => reject(transaction.error || new Error('secret-vault-write-aborted'));
  });
}

async function idbDelete(key) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('secret-vault-delete-failed'));
    transaction.onabort = () => reject(transaction.error || new Error('secret-vault-delete-aborted'));
  });
}

/**
 * Load every vault secret into the cache and migrate legacy
 * localStorage secrets. Resolves true when IndexedDB is in use,
 * false when only the legacy/memory fallbacks are available.
 * Never rejects; repeated calls share one initialization.
 */
export function initSecretVault() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const entries = await idbGetAllEntries();
      idbAvailable = true;
      for (const [key, value] of entries) {
        if (!cache.has(key)) cache.set(key, value);
      }
      // Migrate legacy slots. A value already in cache/IndexedDB wins;
      // the legacy copy is then simply dropped. A legacy value is only
      // removed after its IndexedDB write has landed.
      const candidates = [];
      const legacyToken = legacyGet(LEGACY_TOKEN_KEY);
      if (legacyToken) candidates.push([ACCOUNT_TOKEN_SECRET, legacyToken, LEGACY_TOKEN_KEY]);
      for (const key of legacyKeys()) {
        if (!key.startsWith(E2EE_PREFIX)) continue;
        const value = legacyGet(key);
        if (value) candidates.push([key, value, key]);
      }
      for (const [key, value, legacyKey] of candidates) {
        if (cache.has(key)) {
          legacyRemove(legacyKey);
          continue;
        }
        try {
          await idbPut(key, value);
          cache.set(key, value);
          legacyRemove(legacyKey);
        } catch {
          cache.set(key, value);
        }
      }
      return true;
    } catch {
      // IndexedDB unavailable (private mode, ancient engine): keep the
      // legacy localStorage entries untouched and serve them from the
      // cache for this page instead of destroying the user's secrets.
      idbAvailable = false;
      const legacyToken = legacyGet(LEGACY_TOKEN_KEY);
      if (legacyToken && !cache.has(ACCOUNT_TOKEN_SECRET)) cache.set(ACCOUNT_TOKEN_SECRET, legacyToken);
      for (const key of legacyKeys()) {
        if (!key.startsWith(E2EE_PREFIX) || cache.has(key)) continue;
        const value = legacyGet(key);
        if (value) cache.set(key, value);
      }
      return false;
    }
  })();
  return initPromise;
}

/** The shared initialization promise (starts initialization lazily). */
export function secretVaultReady() {
  return initSecretVault();
}
