// STUN/TURN configuration for browser WebRTC.
//
// TURN credentials are given to browsers by design, so they are not secrets in
// the same sense as the Supabase key. The default uses the Open Relay static
// auth endpoint, which documents a public shared secret; credentials are still
// generated per request and expire, so no fixed TURN password is shipped.
//
// For production, prefer a self-hosted coturn (TURN_URLS + TURN_SECRET) or a
// provider account. Set TURN_DISABLED=1 to return STUN only.

import { createHmac } from 'node:crypto';

export const DEFAULT_STUN_URLS = Object.freeze([
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun2.l.google.com:19302',
  'stun:stun3.l.google.com:19302'
]);

// Public Open Relay "static auth" endpoint. Metered documents this shared
// secret for TURN REST authentication (the same scheme coturn uses).
const OPEN_RELAY_SECRET = 'openrelayprojectsecret';

export const DEFAULT_TURN_URLS = Object.freeze([
  'turn:staticauth.openrelay.metered.ca:80',
  'turn:staticauth.openrelay.metered.ca:443',
  'turn:staticauth.openrelay.metered.ca:443?transport=tcp'
]);

export const DEFAULT_TURN_TTL_SECONDS = 3600;

function splitList(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseTtl(value) {
  const seconds = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(seconds)) return DEFAULT_TURN_TTL_SECONDS;
  return Math.min(Math.max(seconds, 60), 86_400);
}

/**
 * Build a coturn-compatible REST credential:
 *   username   = <expiry-unix-seconds>:<label>
 *   credential = base64(HMAC-SHA1(secret, username))
 */
export function createTurnCredential({
  secret,
  ttlSeconds = DEFAULT_TURN_TTL_SECONDS,
  label = 'hush',
  now = Date.now()
} = {}) {
  const expiry = Math.floor(now / 1000) + ttlSeconds;
  const username = `${expiry}:${label}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, expiresAt: expiry * 1000 };
}

/**
 * Return an RTCPeerConnection `iceServers` array.
 *
 * Precedence for TURN:
 *   1. TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL (static provider creds)
 *   2. TURN_URLS + TURN_SECRET (generated coturn REST credentials)
 *   3. built-in Open Relay static-auth URLs + public shared secret
 * Set TURN_DISABLED=1 to skip TURN entirely.
 */
/** Which TURN backend would serve right now — names only, never secrets. */
export function describeTurn(env = process.env) {
  if (/^(1|true|yes|on)$/i.test(String(env.TURN_DISABLED ?? '').trim())) {
    return { backend: 'disabled', ttlSeconds: 0, urlCount: splitList(env.STUN_URLS).length || DEFAULT_STUN_URLS.length };
  }
  const turnUrls = splitList(env.TURN_URLS);
  if (String(env.TURN_USERNAME ?? '').trim() && String(env.TURN_CREDENTIAL ?? '').trim()) {
    return { backend: 'static', ttlSeconds: 0, urlCount: turnUrls.length || DEFAULT_TURN_URLS.length };
  }
  if (String(env.TURN_SECRET ?? '').trim() && turnUrls.length) {
    return { backend: 'selfhosted', ttlSeconds: parseTtl(env.TURN_TTL_SECONDS), urlCount: turnUrls.length };
  }
  if (String(env.TURN_SECRET ?? '').trim()) {
    return { backend: 'selfhosted-secret', ttlSeconds: parseTtl(env.TURN_TTL_SECONDS), urlCount: DEFAULT_TURN_URLS.length };
  }
  return { backend: 'open-relay', ttlSeconds: parseTtl(env.TURN_TTL_SECONDS), urlCount: DEFAULT_TURN_URLS.length };
}

function cleanTurnLabel(value) {
  const label = String(value ?? '').trim().toLowerCase();
  // Labels end up in the TURN username (`<expiry>:<label>`); keep them to
  // a safe slug so an email or device id can never ride along.
  return /^[a-z0-9:_-]{1,64}$/.test(label) ? label : 'hush';
}

export function buildIceServers(env = process.env, now = Date.now(), label = '') {
  const stunUrls = splitList(env.STUN_URLS);
  const servers = [
    { urls: stunUrls.length ? stunUrls : [...DEFAULT_STUN_URLS] }
  ];

  if (/^(1|true|yes|on)$/i.test(String(env.TURN_DISABLED ?? '').trim())) {
    return servers;
  }

  const turnUrls = splitList(env.TURN_URLS);
  const urls = turnUrls.length ? turnUrls : [...DEFAULT_TURN_URLS];
  const username = String(env.TURN_USERNAME ?? '').trim();
  const credential = String(env.TURN_CREDENTIAL ?? '').trim();

  if (username && credential) {
    servers.push({ urls, username, credential });
    return servers;
  }

  const secret = String(env.TURN_SECRET ?? '').trim() || OPEN_RELAY_SECRET;
  const generated = createTurnCredential({
    secret,
    ttlSeconds: parseTtl(env.TURN_TTL_SECONDS),
    label: cleanTurnLabel(label || env.TURN_LABEL),
    now
  });
  servers.push({
    urls,
    username: generated.username,
    credential: generated.credential
  });
  return servers;
}
