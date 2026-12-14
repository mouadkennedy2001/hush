/**
 * Per-device ECDH identity keys (v15.12).
 *
 * Every browser/app install generates one P-256 key pair. The private
 * key never leaves this device (localStorage JWK, same trust level as
 * the existing server group keys); the PUBLIC key is registered with
 * the server (guest or account-bound) together with a SHA-256
 * fingerprint. Room keys are then wrapped per member device: the
 * sender derives a shared secret with the recipient's public key, and
 * only the recipient's private key can unwrap — so the server only
 * ever stores opaque wrapped blobs (see src/room-keys.js).
 */

import { bytesToBase64Url, base64UrlToBytes } from './e2ee.js';
import { getDeviceId } from './servers.js';

const STORAGE_KEY = 'hush:device-keys';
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

async function loadStoredKeys() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.privateJwk || !parsed?.publicRaw || !parsed?.fingerprint) return null;
    const subtle = requireSubtle();
    const [privateKey, publicKey] = await Promise.all([
      subtle.importKey('jwk', parsed.privateJwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']),
      subtle.importKey('raw', base64UrlToBytes(parsed.publicRaw), { name: 'ECDH', namedCurve: 'P-256' }, true, [])
    ]);
    return { privateKey, publicKey, publicRaw: parsed.publicRaw, fingerprint: parsed.fingerprint };
  } catch {
    return null;
  }
}

/** Load the stored device key pair, or generate + persist a new one. */
export async function getOrCreateDeviceKeys() {
  const subtle = requireSubtle();
  const existing = await loadStoredKeys();
  if (existing) return existing;
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits', 'deriveKey']);
  const rawPublic = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const publicRaw = bytesToBase64Url(rawPublic);
  const fingerprint = await fingerprintOfRaw(rawPublic);
  const privateJwk = await subtle.exportKey('jwk', pair.privateKey);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ privateJwk, publicRaw, fingerprint }));
  } catch { /* private-only session still works for this page */ }
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicRaw, fingerprint };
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
