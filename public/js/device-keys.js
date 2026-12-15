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
 *
 * v15.26 adds a SEPARATE ECDSA signing identity (an ECDH key cannot
 * sign): a P-256 key pair whose private half is likewise stored
 * non-exportable in the vault (`device-signing-keys`) and used only
 * to answer server proof challenges (see ensureDeviceProofToken) —
 * possession of it, not the bare deviceId string, is what authorizes
 * sensitive deviceId-keyed writes once the server has the public
 * half enrolled.
 */

import { bytesToBase64Url, base64UrlToBytes } from './e2ee.js';
import { getDeviceId } from './servers.js';
import { initSecretVault, peekSecret, putSecret, readStoredSecret } from './secret-vault.js';

const STORAGE_KEY = 'hush:device-keys';
const DEVICE_SECRET_KEY = 'device-keys';
const SIGNING_STORAGE_KEY = 'hush:device-signing-keys';
const SIGNING_SECRET_KEY = 'device-signing-keys';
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
const SIGN_USAGES = ['sign'];
const VERIFY_USAGES = [];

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

function isCryptoKeyOf(value, algorithmName) {
  if (!value || typeof value !== 'object') return false;
  if (typeof globalThis.CryptoKey === 'function') {
    return value instanceof globalThis.CryptoKey && value.algorithm?.name === algorithmName;
  }
  return value.type === 'private'
    && value.algorithm?.name === algorithmName
    && Array.isArray(value.usages);
}

async function materializeSigningRecord(record) {
  if (!record?.publicRaw || !record?.fingerprint) return null;
  const subtle = requireSubtle();
  let privateKey = null;
  if (isCryptoKeyOf(record.privateKey, 'ECDSA')) {
    privateKey = record.privateKey;
  } else if (record.privateJwk) {
    privateKey = await subtle.importKey('jwk', record.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, SIGN_USAGES);
  }
  if (!privateKey) return null;
  const publicKey = await subtle.importKey('raw', base64UrlToBytes(record.publicRaw), { name: 'ECDSA', namedCurve: 'P-256' }, true, VERIFY_USAGES);
  return { privateKey, publicKey, publicRaw: record.publicRaw, fingerprint: record.fingerprint };
}

function removeLegacySigningKeys() {
  try { localStorage.removeItem(SIGNING_STORAGE_KEY); } catch { /* ignore */ }
}

/**
 * Persist the signing record to the vault with the same discipline as
 * the ECDH record: CryptoKey form verified by a real read-back round
 * trip, vault-JWK fallback when the engine cannot clone CryptoKeys,
 * and the legacy slot dropped only once a vault form has landed.
 */
async function persistSigningRecord(record, privateJwk) {
  if (await putSecret(SIGNING_SECRET_KEY, record)) {
    const stored = await readStoredSecret(SIGNING_SECRET_KEY);
    if (isCryptoKeyOf(stored?.privateKey, 'ECDSA')) {
      removeLegacySigningKeys();
      return true;
    }
  }
  if (privateJwk) {
    const jwkRecord = { privateJwk, publicRaw: record.publicRaw, fingerprint: record.fingerprint };
    if (await putSecret(SIGNING_SECRET_KEY, jwkRecord)) {
      removeLegacySigningKeys();
      return true;
    }
  }
  return false;
}

async function loadStoredSigningKeys() {
  try {
    await initSecretVault();
    const vaulted = peekSecret(SIGNING_SECRET_KEY);
    if (vaulted) {
      const materialized = await materializeSigningRecord(vaulted).catch(() => null);
      if (materialized) return materialized;
    }
    const raw = localStorage.getItem(SIGNING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.privateJwk || !parsed?.publicRaw || !parsed?.fingerprint) return null;
    const subtle = requireSubtle();
    const privateKey = await subtle.importKey('jwk', parsed.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, SIGN_USAGES);
    const record = { privateKey, publicRaw: parsed.publicRaw, fingerprint: parsed.fingerprint };
    await persistSigningRecord(record, parsed.privateJwk);
    return materializeSigningRecord(record);
  } catch {
    return null;
  }
}

async function getOrCreateSigningKeys() {
  const subtle = requireSubtle();
  const existing = await loadStoredSigningKeys();
  if (existing) return existing;
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, SIGN_USAGES);
  const rawPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const publicRaw = bytesToBase64Url(rawPublic);
  const fingerprint = await fingerprintOfRaw(rawPublic);
  const privateJwk = await subtle.exportKey('jwk', pair.privateKey);
  const privateKey = await subtle.importKey('jwk', privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, SIGN_USAGES);
  const record = { privateKey, publicRaw, fingerprint };
  const persisted = await persistSigningRecord(record, privateJwk);
  if (!persisted) {
    try {
      localStorage.setItem(SIGNING_STORAGE_KEY, JSON.stringify({ privateJwk, publicRaw, fingerprint }));
    } catch { /* in-page signing still works for this page */ }
  }
  return { privateKey, publicKey: pair.publicKey, publicRaw, fingerprint };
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

/**
 * Load the stored device key pairs, or generate + persist new ones.
 * The returned object carries the ECDH wrapping identity
 * (privateKey/publicKey/publicRaw/fingerprint, unchanged since
 * v15.12) plus the v15.26 signing identity (signingPrivateKey /
 * signingPublicKey / signingPublicRaw / signingFingerprint), which
 * is generated and persisted independently so an ECDH rotation can
 * never orphan the enrolled signing key (or vice versa).
 */
export async function getOrCreateDeviceKeys() {
  const subtle = requireSubtle();
  let ecdh = await loadStoredKeys();
  if (!ecdh) {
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
    ecdh = { privateKey, publicKey: pair.publicKey, publicRaw, fingerprint };
  }
  let signing = null;
  try {
    signing = await getOrCreateSigningKeys();
  } catch {
    signing = null; // ECDH wrapping must keep working without WebCrypto signing
  }
  return {
    ...ecdh,
    signingPrivateKey: signing?.privateKey || null,
    signingPublicKey: signing?.publicKey || null,
    signingPublicRaw: signing?.publicRaw || '',
    signingFingerprint: signing?.fingerprint || ''
  };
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

/* ---------------- Signed device proofs (v15.26) ----------------
 * The proof token is cached in memory only (never storage): it is
 * short-lived, and keeping it out of IndexedDB/localStorage means a
 * storage dump cannot replay it. Flights are single-flighted so a
 * burst of store writes shares one challenge/verify round trip. */

const proofEncoder = new TextEncoder();
let cachedDeviceProof = { token: '', expiresAt: 0, deviceId: '' };
let deviceProofPromise = null;

async function postProofJson(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

/** Sign one canonical challenge message; returns base64url (ES256, raw r||s). */
export async function signDeviceProofMessage(message, { keys } = {}) {
  const mine = keys || await getOrCreateDeviceKeys();
  if (!mine.signingPrivateKey) throw new Error('device-signing-key-unavailable');
  const subtle = requireSubtle();
  const signature = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    mine.signingPrivateKey,
    proofEncoder.encode(String(message || ''))
  );
  return bytesToBase64Url(new Uint8Array(signature));
}

/**
 * Ensure a valid device proof token, fetching a fresh one when the
 * cached token is missing/expired. If the server has no signing key
 * enrolled for this device yet, the device keys are (re)registered
 * once and the challenge retried. Resolves '' when WebCrypto or the
 * server is unavailable — callers then simply omit the header and
 * the server's legacy path applies to not-yet-enrolled devices.
 */
export async function ensureDeviceProofToken({
  purpose = 'device-actions', deviceId: requestedDeviceId = '', accountToken = '', force = false
} = {}) {
  const deviceId = requestedDeviceId || getDeviceId();
  if (!force && cachedDeviceProof.token && cachedDeviceProof.deviceId === deviceId
    && cachedDeviceProof.expiresAt > Date.now() + 15000) {
    return cachedDeviceProof.token;
  }
  if (deviceProofPromise) return deviceProofPromise;
  deviceProofPromise = (async () => {
    try {
      const keys = await getOrCreateDeviceKeys();
      if (!keys.signingPrivateKey) return '';
      let { res, data } = await postProofJson('/api/device-proofs/challenge', { deviceId, purpose });
      if (!res.ok && (data.error === 'device-signing-key-required' || data.error === 'device-not-found')) {
        try {
          await registerDeviceKeyWithServer({ token: accountToken, label: 'Hush device' });
        } catch { /* the retried challenge reports the real error */ }
        ({ res, data } = await postProofJson('/api/device-proofs/challenge', { deviceId, purpose }));
      }
      if (!res.ok || !data.nonce || !data.message) return '';
      const signature = await signDeviceProofMessage(data.message, { keys });
      const verified = await postProofJson('/api/device-proofs/verify', { deviceId, nonce: data.nonce, signature });
      if (!verified.res.ok || !verified.data.proofToken) {
        cachedDeviceProof = { token: '', expiresAt: 0, deviceId: '' };
        return '';
      }
      cachedDeviceProof = {
        token: verified.data.proofToken,
        expiresAt: Number(verified.data.expiresAt) || Date.now() + 300000,
        deviceId
      };
      return cachedDeviceProof.token;
    } catch {
      return '';
    }
  })();
  try {
    return await deviceProofPromise;
  } finally {
    deviceProofPromise = null;
  }
}

/** Headers carrying a fresh-enough proof token ({} when unavailable). */
export async function deviceProofHeaders(options = {}) {
  try {
    const token = await ensureDeviceProofToken(options);
    return token ? { 'X-Hush-Device-Proof': token } : {};
  } catch {
    return {};
  }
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
      signingPublicKey: keys.signingPublicRaw || '',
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
