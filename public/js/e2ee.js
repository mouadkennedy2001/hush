// Client-side end-to-end encryption for permanent servers.
//
// The AES-GCM key is generated in the browser, stored in the IndexedDB
// secret vault (secret-vault.js, v15.25; legacy localStorage keys are
// migrated on first use) for offline history, and shared out-of-band
// (invite link fragment `#key=...`) or peer-to-peer over a WebRTC Data
// Channel. The server only ever receives ciphertext plus the public
// fingerprint (`kid`) of the key.
//
// Honest limits: this is a shared group key, not Signal's Double Ratchet.
// There is no forward secrecy, no post-compromise security, and no per-device
// identity signature. Anyone who has the key can read (and forge) messages.
// The vault is same-origin readable by page script, so it does not protect
// against XSS in our own pages — it keeps raw keys out of localStorage.

import { peekSecret, setSecret, deleteSecret } from './secret-vault.js';

export const E2EE_VERSION = 1;
export const E2EE_ALGORITHM = 'A256GCM';
export const E2EE_KEY_BYTES = 32;
export const E2EE_IV_BYTES = 12;
export const E2EE_KEY_CODE_PREFIX = 'hush-e2ee:1:';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function e2eeSupported() {
  return Boolean(globalThis.crypto?.subtle && typeof globalThis.crypto.getRandomValues === 'function');
}

function requireCrypto() {
  if (!e2eeSupported()) throw new Error('e2ee-unsupported');
  return globalThis.crypto;
}

export function bytesToBase64Url(value) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value) {
  const raw = String(value ?? '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('e2ee-bad-base64');
  const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** A new random 256-bit group key, encoded as base64url. */
export function generateKeyRaw() {
  const crypto = requireCrypto();
  const bytes = new Uint8Array(E2EE_KEY_BYTES);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

/** Public fingerprint of a raw key: SHA-256, first 16 bytes, hex. */
export async function keyFingerprint(rawKey) {
  const crypto = requireCrypto();
  const digest = await crypto.subtle.digest('SHA-256', base64UrlToBytes(rawKey));
  return [...new Uint8Array(digest).slice(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export async function importE2eeKey(rawKey) {
  const crypto = requireCrypto();
  const bytes = base64UrlToBytes(rawKey);
  if (bytes.length !== E2EE_KEY_BYTES) throw new Error('e2ee-bad-key');
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function associatedData(serverId, context) {
  return encoder.encode(`hush-e2ee:${E2EE_VERSION}:${serverId}:${context}`);
}

async function encrypt(key, plaintext, { serverId, context, kid }) {
  const crypto = requireCrypto();
  const iv = new Uint8Array(E2EE_IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(serverId, context) },
    key,
    plaintext
  );
  return {
    v: E2EE_VERSION,
    alg: E2EE_ALGORITHM,
    kid,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(ciphertext)
  };
}

async function decrypt(key, envelope, { serverId, context }) {
  const crypto = requireCrypto();
  if (!envelope || envelope.v !== E2EE_VERSION || envelope.alg !== E2EE_ALGORITHM) {
    throw new Error('e2ee-bad-envelope');
  }
  const iv = base64UrlToBytes(envelope.iv);
  if (iv.length !== E2EE_IV_BYTES) throw new Error('e2ee-bad-iv');
  return crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(serverId, context) },
    key,
    base64UrlToBytes(envelope.ct)
  );
}

/** Encrypt a chat message into the server-visible envelope. */
export async function encryptText(key, text, { serverId, kid }) {
  return encrypt(key, encoder.encode(String(text ?? '')), { serverId, context: 'text', kid });
}

/** Decrypt a chat message envelope. Throws when the key is wrong. */
export async function decryptText(key, envelope, { serverId }) {
  const plaintext = await decrypt(key, envelope, { serverId, context: 'text' });
  return decoder.decode(plaintext);
}

/** Encrypt the small { name, mime, size } metadata blob. */
export async function encryptAttachmentMeta(key, meta, { serverId, kid }) {
  const json = JSON.stringify({
    name: String(meta?.name ?? 'File').slice(0, 120),
    mime: String(meta?.mime ?? 'application/octet-stream').slice(0, 100),
    size: Number.isFinite(Number(meta?.size)) ? Number(meta.size) : 0
  });
  return encrypt(key, encoder.encode(json), { serverId, context: 'file-meta', kid });
}

export async function decryptAttachmentMeta(key, envelope, { serverId }) {
  const plaintext = await decrypt(key, envelope, { serverId, context: 'file-meta' });
  const meta = JSON.parse(decoder.decode(plaintext));
  return {
    name: String(meta?.name ?? 'File').slice(0, 120) || 'File',
    mime: String(meta?.mime ?? 'application/octet-stream').slice(0, 100),
    size: Number.isFinite(Number(meta?.size)) ? Number(meta.size) : 0
  };
}

/** Encrypt raw file bytes. Returns { fileIv, ciphertext }. */
export async function encryptFileBytes(key, bytes, { serverId }) {
  const crypto = requireCrypto();
  const iv = new Uint8Array(E2EE_IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(serverId, 'file') },
    key,
    bytes
  );
  return { fileIv: bytesToBase64Url(iv), ciphertext: new Uint8Array(ciphertext) };
}

/** Decrypt raw file bytes with the file IV from attachment.e2ee. */
export async function decryptFileBytes(key, ciphertext, { serverId, fileIv }) {
  const crypto = requireCrypto();
  const iv = base64UrlToBytes(fileIv);
  if (iv.length !== E2EE_IV_BYTES) throw new Error('e2ee-bad-iv');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: associatedData(serverId, 'file') },
    key,
    ciphertext
  );
  return new Uint8Array(plaintext);
}

/* ---------------- Key storage + sharing formats ---------------- */

const KEY_STORAGE_PREFIX = 'hush:e2ee:';

export function serverKeyStorageId(serverId) {
  return `${KEY_STORAGE_PREFIX}${serverId}`;
}

export function loadServerKey(serverId) {
  try {
    const raw = peekSecret(serverKeyStorageId(serverId)) || '';
    return /^[A-Za-z0-9_-]{43}$/.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

export function saveServerKey(serverId, rawKey) {
  try {
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(rawKey || ''))) return false;
    setSecret(serverKeyStorageId(serverId), rawKey);
    return true;
  } catch {
    return false;
  }
}

export function clearServerKey(serverId) {
  try { deleteSecret(serverKeyStorageId(serverId)); } catch { /* ignore */ }
}

export function formatKeyCode(serverId, rawKey) {
  return `${E2EE_KEY_CODE_PREFIX}${serverId}:${rawKey}`;
}

/**
 * Accept a key code (`hush-e2ee:1:<serverId>:<key>`), a raw key, or an invite
 * URL containing `#key=<key>`. Returns { serverId, key } or null.
 */
export function parseKeyInput(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const code = text.match(/^hush-e2ee:1:([A-Za-z0-9_-]+):([A-Za-z0-9_-]{43})$/);
  if (code) return { serverId: code[1], key: code[2] };
  if (/^[A-Za-z0-9_-]{43}$/.test(text)) return { serverId: '', key: text };
  const inline = text.match(/[#?&]key=([A-Za-z0-9_-]{43})/);
  if (inline) {
    const id = text.match(/\/s\/([A-Za-z0-9_-]+)/);
    return { serverId: id ? id[1] : '', key: inline[1] };
  }
  try {
    const url = new URL(text, window.location.origin);
    const key = new URLSearchParams(url.hash.replace(/^#/, '')).get('key') || '';
    if (/^[A-Za-z0-9_-]{43}$/.test(key)) {
      const id = url.pathname.match(/\/s\/([^/?#]+)/);
      return { serverId: id ? decodeURIComponent(id[1]) : '', key };
    }
  } catch { /* not a URL */ }
  return null;
}

/** Read `#key=...` from the current URL without keeping it in the address bar. */
export function takeKeyFromUrl() {
  let raw = '';
  try {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    raw = params.get('key') || '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) raw = '';
    if (raw) {
      const clean = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(window.history.state, '', clean);
    }
  } catch { /* ignore */ }
  return raw;
}

export function withKeyFragment(url, rawKey) {
  if (!rawKey || !/^[A-Za-z0-9_-]{43}$/.test(rawKey)) return url;
  const base = String(url).split('#')[0];
  return `${base}#key=${rawKey}`;
}
