/**
 * Per-device ECDH identity keys (v15.12).
 *
 * Every browser/app install generates one P-256 key pair. The private
 * key never leaves this device: since v15.25 it is stored in the
 * IndexedDB secret vault (secret-vault.js) as a NON-EXPORTABLE
 * CryptoKey object — page script can use it to derive wrap keys but
 * can no longer read the key material back out as a JWK string.
 * Legacy localStorage JWKs are migrated on first load (imported
 * non-exportable, persisted to the vault, then removed); engines
 * that cannot structured-clone a CryptoKey into IndexedDB fall back
 * to a JWK record inside the vault, and engines with no IndexedDB
 * keep the old localStorage slot rather than orphaning wrapped keys.
 * The PUBLIC key is registered with the server (guest or
 * account-bound) together with a SHA-256 fingerprint. Room keys are
 * then wrapped per member device: the sender derives a shared
 * secret with the recipient's public key, and only the recipient's
 * private key can unwrap — so the server only ever stores opaque
 * wrapped blobs (see src/room-keys.js).
 */

import { bytesToBase64Url, base64UrlToBytes } from './e2ee.js';
import { getDeviceId } from './servers.js';
import { initSecretVault, peekSecret, putSecret, readStoredSecret } from './secret-vault.js';

const STORAGE_KEY = 'hush:device-keys';
const DEVICE_SECRET_KEY = 'device-keys';
const WRAP_IV_BYTES = 12;

function requireSubtle() {
  if (!(globalThis.crypto?.subtle && typeof globalThis.crypto.getRandomValues === 'function')) {
    throw new Error('device-keys-unsupported');
  }
  return globalThis.crypto.subtle;
}

async function fingerprintOfRaw(rawPublic) {
  const subtle = requireSubtle();
  const digest = await subtle.digest('SHA-256', rawPublic);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const DERIVE_USAGES = ['deriveBits', 'deriveKey'];

function isStoredCryptoKey(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof globalThis.CryptoKey === 'function') return value instanceof globalThis.CryptoKey;
  return value.type === 'private'
    && value.algorithm?.name === 'ECDH'
    && Array.isArray(value.usages);
}

async function materializeRecord(record) {
  if (!record?.publicRaw || !record?.fingerprint) return null;
  const subtle = requireSubtle();
  let privateKey = null;
  if (isStoredCryptoKey(record.privateKey)) {
    privateKey = record.privateKey;
  } else if (record.privateJwk) {
    privateKey = await subtle.importKey('jwk', record.privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, DERIVE_USAGES);
  }
  if (!privateKey) return null;
  const publicKey = await subtle.importKey('raw', base64UrlToBytes(record.publicRaw), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
  return { privateKey, publicKey, publicRaw: record.publicRaw, fingerprint: record.fingerprint };
}

function removeLegacyKeys() {
  try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
}

/**
 * Persist the device record to the vault. Prefers the non-exportable
 * CryptoKey form; falls back to a JWK record inside the vault when
 * the engine cannot structured-clone a CryptoKey into IndexedDB.
 * Resolves true once any vault form landed (legacy slot then dropped).
 */
async function persistDeviceRecord(record, privateJwk) {
  if (await putSecret(DEVICE_SECRET_KEY, record)) {
    // Verify the engine really round-trips CryptoKey clones through
    // IndexedDB before trusting this form (and dropping the legacy
    // slot): an engine that silently degrades the clone on read
    // would otherwise orphan every wrapped room key on next load.
    const stored = await readStoredSecret(DEVICE_SECRET_KEY);
    if (isStoredCryptoKey(stored?.privateKey)) {
      removeLegacyKeys();
      return true;
    }
  }
  if (privateJwk) {
    const jwkRecord = { privateJwk, publicRaw: record.publicRaw, fingerprint: record.fingerprint };
    if (await putSecret(DEVICE_SECRET_KEY, jwkRecord)) {
      removeLegacyKeys();
      return true;
    }
  }
  return false;
}

async function loadStoredKeys() {
  try {
    await initSecretVault();
    const vaulted = peekSecret(DEVICE_SECRET_KEY);
    if (vaulted) {
      const materialized = await materializeRecord(vaulted).catch(() => null);
      if (materialized) return materialized;
    }
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.privateJwk || !parsed?.publicRaw || !parsed?.fingerprint) return null;
    const subtle = requireSubtle();
    const privateKey = await subtle.importKey('jwk', parsed.privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, DERIVE_USAGES);
    const record = { privateKey, publicRaw: parsed.publicRaw, fingerprint: parsed.fingerprint };
    // Migrate now; if persistence fails the legacy slot is KEPT so the
    // wrapped room keys this device can unwrap are never orphaned.
    await persistDeviceRecord(record, parsed.privateJwk);
    return materializeRecord(record);
  } catch {
    return null;
  }
}

/** Load the stored device key pair, or generate + persist a new one. */
export async function getOrCreateDeviceKeys() {
  const subtle = requireSubtle();
  const existing = await loadStoredKeys();
  if (existing) return existing;
  // Generate extractable only long enough to export the public half
  // and re-import the private half as non-exportable for storage.
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, DERIVE_USAGES);
  const rawPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const publicRaw = bytesToBase64Url(rawPublic);
  const fingerprint = await fingerprintOfRaw(rawPublic);
  const privateJwk = await subtle.exportKey('jwk', pair.privateKey);
  const privateKey = await subtle.importKey('jwk', privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, DERIVE_USAGES);
  const record = { privateKey, publicRaw, fingerprint };
  const persisted = await persistDeviceRecord(record, privateJwk);
  if (!persisted) {
    // No working vault at all (IndexedDB blocked): keep the pre-v15.25
    // localStorage JWK so the device identity survives reloads instead
    // of silently re-keying and orphaning wrapped room keys.
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ privateJwk, publicRaw, fingerprint }));
    } catch { /* private-only session still works for this page */ }
  }
  return { privateKey, publicKey: pair.publicKey, publicRaw, fingerprint };
}

async function importPeerPublicKey(publicRaw) {
  const subtle = requireSubtle();
  return subtle.importKey('raw', base64UrlToBytes(publicRaw), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

async function deriveAesKey(privateKey, peerPublicKey, usages) {
  const subtle = requireSubtle();
  return subtle.deriveKey(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

/**
 * Wrap a raw room key (base64url, 32 bytes) for one peer device.
 * Returns an opaque blob `v1.<iv>.<ciphertext>` fit for the server.
 */
export async function wrapRoomKeyForPeer(rawRoomKey, { myKeys, peerPublicRaw }) {
  const subtle = requireSubtle();
  const mine = myKeys || await getOrCreateDeviceKeys();
  const peer = await importPeerPublicKey(peerPublicRaw);
  const aes = await deriveAesKey(mine.privateKey, peer, ['encrypt']);
  const iv = new Uint8Array(WRAP_IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    aes,
    base64UrlToBytes(rawRoomKey)
  );
  return `v1.${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(ct))}`;
}

/** Unwrap a room key blob with this device's private key + sender's public key. */
export async function unwrapRoomKeyForMe(wrapped, { myKeys, peerPublicRaw }) {
  const subtle = requireSubtle();
  const mine = myKeys || await getOrCreateDeviceKeys();
  const match = String(wrapped || '').match(/^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!match) throw new Error('device-keys-bad-blob');
  const peer = await importPeerPublicKey(peerPublicRaw);
  const aes = await deriveAesKey(mine.privateKey, peer, ['decrypt']);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(match[1]) },
    aes,
    base64UrlToBytes(match[2])
  );
  return bytesToBase64Url(new Uint8Array(plain));
}

/** Register this device's public key with the Hush server (guest or signed-in). */
export async function registerDeviceKeyWithServer({ token = '', label = 'Hush device' } = {}) {
  const keys = await getOrCreateDeviceKeys();
  const res = await fetch('/api/device-keys', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({
      deviceId: getDeviceId(),
      fingerprint: keys.fingerprint,
      publicKey: keys.publicRaw,
      label
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'device-key-register-failed');
  return { keys, device: data.device || null };
}

export async function fetchDeviceKey(fingerprint) {
  const res = await fetch(`/api/device-keys/${encodeURIComponent(fingerprint)}`, { cache: 'no-store' });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return data.deviceKey || null;
}
