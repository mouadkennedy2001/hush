import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACCOUNT_TOKEN_SECRET, initSecretVault, isSecretVaultPersistent,
  peekSecret, setSecret, deleteSecret, clearSecretsByPrefix, flushSecretWrites
} from '../public/js/secret-vault.js';
import {
  loadServerKey, saveServerKey, clearServerKey, bytesToBase64Url, base64UrlToBytes, generateKeyRaw
} from '../public/js/e2ee.js';
import { getOrCreateDeviceKeys, wrapRoomKeyForPeer, unwrapRoomKeyForMe } from '../public/js/device-keys.js';
import { getAccountToken, loginAccount, logoutAccount } from '../public/js/accounts.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

/* ---------- minimal fake IndexedDB + localStorage (single vault lifecycle) ---------- */

const fakeState = { failCryptoClone: false, degradeCryptoClone: false };
const idbDatabases = new Map(); // dbName -> Map(storeName -> Map(key -> value))

function fakeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
}

function succeedRequest(req, result) {
  queueMicrotask(() => {
    req.result = result;
    req.onsuccess?.({ target: req });
  });
}

function makeStoreApi(records, tx) {
  return {
    getAllKeys() {
      const req = fakeRequest();
      succeedRequest(req, [...records.keys()]);
      return req;
    },
    getAll() {
      const req = fakeRequest();
      succeedRequest(req, [...records.values()]);
      return req;
    },
    get(key) {
      const req = fakeRequest();
      succeedRequest(req, records.get(key));
      return req;
    },
    put(value, key) {
      const req = fakeRequest();
      queueMicrotask(() => {
        const isCryptoRecord = value && typeof value === 'object'
          && value.privateKey && typeof value.privateKey === 'object' && 'algorithm' in value.privateKey;
        if (fakeState.failCryptoClone && isCryptoRecord) {
          tx.error = new Error('DataCloneError');
          tx.onerror?.({ target: tx });
          return;
        }
        if (fakeState.degradeCryptoClone && isCryptoRecord) {
          // Engine silently degrades the clone to a plain object on read.
          records.set(key, { ...value, privateKey: { type: 'private', algorithm: { name: 'ECDH' }, usages: ['deriveBits', 'deriveKey'] } });
          req.result = key;
          req.onsuccess?.({ target: req });
          queueMicrotask(() => tx.oncomplete?.());
          return;
        }
        records.set(key, value);
        req.result = key;
        req.onsuccess?.({ target: req });
        queueMicrotask(() => tx.oncomplete?.());
      });
      return req;
    },
    delete(key) {
      const req = fakeRequest();
      queueMicrotask(() => {
        records.delete(key);
        req.result = undefined;
        req.onsuccess?.({ target: req });
        queueMicrotask(() => tx.oncomplete?.());
      });
      return req;
    }
  };
}

function makeDatabase(stores) {
  return {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      return makeStoreApi(stores.get(name), tx);
    },
    transaction(storeName) {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      tx.objectStore = () => makeStoreApi(stores.get(storeName), tx);
      return tx;
    },
    close() {}
  };
}

const fakeIndexedDB = {
  open(name) {
    const req = fakeRequest();
    queueMicrotask(() => {
      const existed = idbDatabases.has(name);
      if (!existed) idbDatabases.set(name, new Map());
      req.result = makeDatabase(idbDatabases.get(name));
      if (!existed) req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  }
};

function vaultRecords() {
  return idbDatabases.get('hush-secrets')?.get('secrets') || new Map();
}

const lsData = new Map();
const fakeLocalStorage = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'getItem') return (key) => (lsData.has(key) ? lsData.get(key) : null);
    if (prop === 'setItem') return (key, value) => { lsData.set(key, String(value)); };
    if (prop === 'removeItem') return (key) => { lsData.delete(key); };
    if (prop === 'clear') return () => { lsData.clear(); };
    if (prop === 'key') return (index) => [...lsData.keys()][index] ?? null;
    if (prop === 'length') return lsData.size;
    if (typeof prop === 'string' && lsData.has(prop)) return lsData.get(prop);
    return undefined;
  },
  ownKeys: () => [...lsData.keys()],
  getOwnPropertyDescriptor(_target, prop) {
    return lsData.has(prop)
      ? { enumerable: true, configurable: true, value: lsData.get(prop) }
      : undefined;
  },
  has: (_target, prop) => lsData.has(prop)
});

globalThis.indexedDB = fakeIndexedDB;
globalThis.localStorage = fakeLocalStorage;

const KEY_A = 'A'.repeat(43);
const KEY_B = 'B'.repeat(43);
const KEY_C = 'C'.repeat(43);

/* ---------------- vault migration ---------------- */

test('v15.25 vault: legacy token + e2ee keys migrate to IndexedDB and leave localStorage', async () => {
  lsData.set('hush:account-token', 'tok-legacy-1');
  lsData.set('hush:e2ee:srv_legacy1', KEY_A);
  lsData.set('hush:device', 'device-test-1');
  lsData.set('hush:name', 'Jon');

  // Pre-init sync reads still see the legacy slots (read-through fallback).
  assert.equal(peekSecret(ACCOUNT_TOKEN_SECRET), 'tok-legacy-1');
  assert.equal(loadServerKey('srv_legacy1'), KEY_A);

  assert.equal(await initSecretVault(), true, 'fake IndexedDB initializes');
  assert.equal(isSecretVaultPersistent(), true);
  assert.equal(await initSecretVault(), true, 'init is shared/single-flight');

  assert.equal(lsData.has('hush:account-token'), false, 'legacy token removed after IDB write');
  assert.equal(lsData.has('hush:e2ee:srv_legacy1'), false, 'legacy e2ee key removed after IDB write');
  assert.equal(lsData.get('hush:device'), 'device-test-1', 'non-secret keys untouched');
  assert.equal(lsData.get('hush:name'), 'Jon', 'unrelated keys untouched');

  assert.equal(peekSecret(ACCOUNT_TOKEN_SECRET), 'tok-legacy-1');
  assert.equal(loadServerKey('srv_legacy1'), KEY_A);
  assert.equal(vaultRecords().get(ACCOUNT_TOKEN_SECRET), 'tok-legacy-1');
  assert.equal(vaultRecords().get('hush:e2ee:srv_legacy1'), KEY_A);
});

test('v15.25 vault: set/delete/clearByPrefix persist through the write chain', async () => {
  setSecret('hush:e2ee:srv_2', KEY_B);
  assert.equal(loadServerKey('srv_2'), KEY_B, 'sync read right after sync write');
  await flushSecretWrites();
  assert.equal(vaultRecords().get('hush:e2ee:srv_2'), KEY_B);

  assert.equal(saveServerKey('srv_3', KEY_C), true);
  assert.equal(loadServerKey('srv_3'), KEY_C);
  await flushSecretWrites();
  assert.equal(vaultRecords().get('hush:e2ee:srv_3'), KEY_C);

  clearServerKey('srv_3');
  assert.equal(loadServerKey('srv_3'), '');
  await flushSecretWrites();
  assert.equal(vaultRecords().has('hush:e2ee:srv_3'), false);

  const removed = await clearSecretsByPrefix('hush:e2ee:');
  assert.ok(removed >= 2, 'prefix clear reports removals');
  assert.equal(loadServerKey('srv_legacy1'), '');
  assert.equal(loadServerKey('srv_2'), '');
  assert.equal(vaultRecords().has('hush:e2ee:srv_legacy1'), false);
  assert.equal(vaultRecords().has('hush:e2ee:srv_2'), false);

  deleteSecret(ACCOUNT_TOKEN_SECRET);
  await flushSecretWrites();
  assert.equal(peekSecret(ACCOUNT_TOKEN_SECRET), undefined);
  assert.equal(vaultRecords().has(ACCOUNT_TOKEN_SECRET), false);
});

/* ---------------- device keys ---------------- */

test('v15.25 device keys: fresh generation stores a non-exportable CryptoKey and round-trips', async () => {
  const keys = await getOrCreateDeviceKeys();
  assert.ok(keys.fingerprint && keys.publicRaw);
  assert.equal(keys.privateKey.extractable, false, 'private key is non-exportable');
  assert.equal(lsData.has('hush:device-keys'), false, 'no JWK in localStorage');
  const record = vaultRecords().get('device-keys');
  assert.ok(record?.privateKey, 'vault record holds the CryptoKey object');
  assert.equal(record.privateKey.extractable, false);
  assert.equal(record.privateJwk, undefined, 'no JWK material in the vault record');
  await assert.rejects(
    () => globalThis.crypto.subtle.exportKey('jwk', keys.privateKey),
    'exporting the stored private key must fail'
  );

  const again = await getOrCreateDeviceKeys();
  assert.equal(again.fingerprint, keys.fingerprint, 'same identity across loads');

  // ECDH wrap/unwrap still works with the non-exportable private key.
  const subtle = globalThis.crypto.subtle;
  const peer = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']);
  const peerRaw = bytesToBase64Url(new Uint8Array(await subtle.exportKey('raw', peer.publicKey)));
  const rawRoomKey = generateKeyRaw();
  const blob = await wrapRoomKeyForPeer(rawRoomKey, { myKeys: keys, peerPublicRaw: peerRaw });
  const unwrapped = await unwrapRoomKeyForMe(blob, { myKeys: { privateKey: peer.privateKey }, peerPublicRaw: keys.publicRaw });
  assert.equal(unwrapped, rawRoomKey);
});

test('v15.25 device keys: CryptoKey clone failure falls back to a vault JWK record', async () => {
  deleteSecret('device-keys');
  await flushSecretWrites();
  assert.equal(vaultRecords().has('device-keys'), false);

  fakeState.failCryptoClone = true;
  try {
    const keys = await getOrCreateDeviceKeys();
    assert.equal(keys.privateKey.extractable, false, 'in-page key stays non-exportable');
    const record = vaultRecords().get('device-keys');
    assert.ok(record?.privateJwk, 'fallback persists JWK inside the vault instead');
    assert.equal(record.privateKey, undefined);
    assert.equal(lsData.has('hush:device-keys'), false, 'fallback does not resurrect localStorage JWK');
    const again = await getOrCreateDeviceKeys();
    assert.equal(again.fingerprint, keys.fingerprint, 'fallback record materializes the same identity');
    assert.equal(again.privateKey.extractable, false);
  } finally {
    fakeState.failCryptoClone = false;
  }

  // Silent-degradation variant: the put "succeeds" but reads back a
  // plain object, so the round-trip verification must reject it and
  // land on the vault JWK fallback instead of trusting the clone.
  deleteSecret('device-keys');
  await flushSecretWrites();
  fakeState.degradeCryptoClone = true;
  try {
    const keys = await getOrCreateDeviceKeys();
    const record = vaultRecords().get('device-keys');
    assert.ok(record?.privateJwk, 'degraded clone falls back to the vault JWK record');
    assert.equal(record.privateKey, undefined);
    assert.equal(lsData.has('hush:device-keys'), false);
    const again = await getOrCreateDeviceKeys();
    assert.equal(again.fingerprint, keys.fingerprint);
  } finally {
    fakeState.degradeCryptoClone = false;
  }
});

test('v15.25 device keys: legacy localStorage JWK migrates and is removed', async () => {
  deleteSecret('device-keys');
  await flushSecretWrites();

  const subtle = globalThis.crypto.subtle;
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']);
  const rawPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const publicRaw = bytesToBase64Url(rawPublic);
  const digest = await subtle.digest('SHA-256', rawPublic);
  const fingerprint = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const privateJwk = await subtle.exportKey('jwk', pair.privateKey);
  lsData.set('hush:device-keys', JSON.stringify({ privateJwk, publicRaw, fingerprint }));

  const keys = await getOrCreateDeviceKeys();
  assert.equal(keys.fingerprint, fingerprint, 'identity preserved through migration');
  assert.equal(keys.publicRaw, publicRaw);
  assert.equal(keys.privateKey.extractable, false, 'migrated key imported non-exportable');
  assert.equal(lsData.has('hush:device-keys'), false, 'legacy JWK removed after vault write');
  const record = vaultRecords().get('device-keys');
  assert.equal(record?.privateKey?.extractable, false, 'vault now holds the CryptoKey form');

  // The migrated identity still unwraps what the old key wrapped.
  const peer = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']);
  const peerRaw = bytesToBase64Url(new Uint8Array(await subtle.exportKey('raw', peer.publicKey)));
  const rawRoomKey = generateKeyRaw();
  const blob = await wrapRoomKeyForPeer(rawRoomKey, { myKeys: keys, peerPublicRaw: peerRaw });
  const unwrapped = await unwrapRoomKeyForMe(blob, { myKeys: { privateKey: peer.privateKey }, peerPublicRaw: keys.publicRaw });
  assert.equal(unwrapped, rawRoomKey);
  void base64UrlToBytes;
});

/* ---------------- account token ---------------- */

test('v15.25 account token: login stores the token in the vault, not localStorage', async () => {
  lsData.set('hush:account-token', 'tok-legacy-2');
  assert.equal(getAccountToken(), 'tok-legacy-2', 'legacy read-through before migration');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), '/api/accounts/login');
    return {
      ok: true,
      json: async () => ({ token: 'tok-new-3', account: { email: 'a@b.c', keyEpoch: 2 } })
    };
  };
  try {
    const data = await loginAccount({ email: 'a@b.c', password: 'long-enough-password' });
    assert.equal(data.token, 'tok-new-3');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(getAccountToken(), 'tok-new-3');
  assert.equal(lsData.has('hush:account-token'), false, 'token never written to localStorage');
  assert.equal(vaultRecords().get(ACCOUNT_TOKEN_SECRET), 'tok-new-3', 'token persisted in the vault');
  // Display metadata (email/keyEpoch) staying in localStorage is by design.
  assert.equal(JSON.parse(lsData.get('hush:account')).email, 'a@b.c');

  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });
  try {
    await logoutAccount();
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(getAccountToken(), '', 'logout clears the vault token');
  await flushSecretWrites();
  assert.equal(vaultRecords().has(ACCOUNT_TOKEN_SECRET), false);
});

/* ---------------- wiring ---------------- */

test('v15.25 wiring: vault backs token, e2ee keys and device keys; consumers await init', async () => {
  const vault = await read('public/js/secret-vault.js');
  assert.match(vault, /indexedDB\.open\(DB_NAME/, 'vault opens IndexedDB');
  assert.match(vault, /hush-secrets/, 'dedicated secrets database');
  assert.match(vault, /legacyRemove\(legacyKey\)/, 'legacy slots removed only in the migration path');

  const accounts = await read('public/js/accounts.js');
  assert.match(accounts, /setSecret\(ACCOUNT_TOKEN_SECRET/, 'token saved via the vault');
  assert.doesNotMatch(accounts, /localStorage\.setItem\(TOKEN_KEY/, 'token never set in localStorage');
  assert.match(accounts, /clearSecretsByPrefix\('hush:e2ee:'\)/, 'key rotation clears vault e2ee keys');
  assert.match(accounts, /await initSecretVault\(\)/, 'accounts init warms the vault');

  const e2ee = await read('public/js/e2ee.js');
  assert.match(e2ee, /peekSecret\(serverKeyStorageId/, 'e2ee reads go through the vault');
  assert.doesNotMatch(e2ee, /localStorage\.setItem\(serverKeyStorageId/, 'e2ee writes leave localStorage');

  const deviceKeys = await read('public/js/device-keys.js');
  assert.match(deviceKeys, /putSecret\(DEVICE_SECRET_KEY/, 'device record persisted via the vault');
  assert.match(deviceKeys, /false, DERIVE_USAGES/, 'device private key imported non-exportable');
  assert.match(deviceKeys, /persistDeviceRecord/, 'clone-failure fallback path exists');
  assert.match(deviceKeys, /readStoredSecret\(DEVICE_SECRET_KEY\)/, 'CryptoKey round-trip verified before legacy removal');

  for (const rel of ['public/js/room.js', 'public/js/server.js', 'public/js/servers.js', 'public/js/landing.js']) {
    const src = await read(rel);
    assert.match(src, /initSecretVault\(\)/, `${rel} awaits vault init before key reads`);
  }
});

/* ---------------- version pins ---------------- */

test('v15.25 version pins: 15.25.0 everywhere, shell v28, libraries log untouched', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.25.0');
  assert.match(await read('src/constants.js'), /HUSH_VERSION = '15\.25\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.25.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.25\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.25\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].kind, 'feature');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  assert.match(changelog.entries[1].titleEn, /^v15\.24\.0:/, 'previous entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.22.0', 'no library changes this batch');
  assert.equal(libs.entries[0].library, 'designer');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.25\.0"/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.25.0');
  assert.match(await read('public/sw.js'), /hush-shell-v28/, 'SW shell bumped');
});
