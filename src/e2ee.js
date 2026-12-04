// Server-side validation for client-side end-to-end encryption envelopes.
//
// The server NEVER sees a key. It only stores/relays opaque AES-GCM
// ciphertext plus a public key fingerprint (`kid`) used by browsers to make
// sure they are using the same group key.

export const E2EE_VERSION = 1;
export const E2EE_ALGORITHM = 'A256GCM';

// 2,000 characters can be up to 8 KB of UTF-8; base64url + GCM tag stays
// comfortably below this. Anything larger is rejected before it is stored.
export const MAX_E2EE_TEXT_BYTES = 20_000;
export const MAX_E2EE_META_BYTES = 4_096;

const KID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const IV_RE = /^[A-Za-z0-9_-]{16}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Validate an opaque text ciphertext envelope:
 *   { v: 1, alg: 'A256GCM', kid, iv, ct }
 * Returns a freshly built object so unknown fields cannot be smuggled into
 * storage or broadcasts.
 */
export function cleanE2eeEnvelope(raw, { maxLength = MAX_E2EE_TEXT_BYTES } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.v !== E2EE_VERSION || raw.alg !== E2EE_ALGORITHM) return null;
  const kid = String(raw.kid ?? '');
  const iv = String(raw.iv ?? '');
  const ct = String(raw.ct ?? '');
  if (!KID_RE.test(kid)) return null;
  if (!IV_RE.test(iv)) return null;
  if (!ct || ct.length > maxLength || !B64URL_RE.test(ct)) return null;
  return { v: E2EE_VERSION, alg: E2EE_ALGORITHM, kid, iv, ct };
}

/**
 * Validate encrypted attachment metadata:
 *   { v, alg, kid, fileIv, meta: <envelope> }
 * `meta` encrypts { name, mime, size } so the server cannot read file names
 * or content types either.
 */
export function cleanAttachmentCrypto(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.v !== E2EE_VERSION || raw.alg !== E2EE_ALGORITHM) return null;
  const kid = String(raw.kid ?? '');
  const fileIv = String(raw.fileIv ?? '');
  if (!KID_RE.test(kid)) return null;
  if (!IV_RE.test(fileIv)) return null;
  const meta = cleanE2eeEnvelope(raw.meta, { maxLength: MAX_E2EE_META_BYTES });
  if (!meta || meta.kid !== kid) return null;
  return { v: E2EE_VERSION, alg: E2EE_ALGORITHM, kid, fileIv, meta };
}

/** True when a stored message/attachment carries client-side ciphertext. */
export function hasE2ee(value) {
  return Boolean(value && typeof value === 'object' && value.v === E2EE_VERSION && value.alg === E2EE_ALGORITHM);
}
