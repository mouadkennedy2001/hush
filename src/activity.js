// "Playing now" activity (Discord-style rich presence for games).
//
// An activity is ephemeral presence metadata only: it is never persisted to
// disk, it lives on the in-memory participant records and is broadcast to the
// room/server the user is currently inside. The shape is deliberately tiny:
//
//   { name: 'Valorant', platform: 'pc', source: 'detected', startedAt: 1700… }
//
// - name:     display name of the game/app (1–64 chars, plain text only)
// - platform: 'pc' | 'steam' | 'xbox' | 'playstation' | 'nintendo' | 'other'
// - source:   'detected' (desktop app auto-detection) | 'manual' (user picked)
// - startedAt: epoch ms when this activity was first reported
// - appid:    optional Steam app id (digits only, v15.20) — powers the
//             game artwork + live player counter on viewer clients
//
// Only the desktop app reports activities (it is the only client that can
// detect running games), but the server accepts the same cleaned shape from
// any client — a web client simply never sends one.

import { stripInvisible } from './security.js';

export const ACTIVITY_PLATFORMS = new Set([
  'pc', 'steam', 'xbox', 'playstation', 'nintendo', 'other'
]);
export const ACTIVITY_SOURCES = new Set(['detected', 'manual']);
export const MAX_ACTIVITY_NAME_LENGTH = 64;

// An activity older than a week, or stamped in the future, is treated as
// "just started" rather than trusted blindly.
const MAX_ACTIVITY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 1000;

/**
 * Validate + normalize a client-supplied activity. Returns a fresh object
 * with only the public fields, or null when the payload is not a plausible
 * activity (empty name, wrong types, URL-ish names, …).
 */
export function cleanActivity(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const name = stripInvisible(String(raw.name ?? ''))
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ACTIVITY_NAME_LENGTH);
  if (!name) return null;
  // Game names are plain text: reject anything that looks like a URL/path so
  // the field can never be (ab)used as a link or smuggle markup.
  if (name.includes('://') || name.startsWith('/')) return null;

  const platformRaw = String(raw.platform ?? 'other').trim().toLowerCase();
  const platform = ACTIVITY_PLATFORMS.has(platformRaw) ? platformRaw : 'other';

  const sourceRaw = String(raw.source ?? 'manual').trim().toLowerCase();
  const source = ACTIVITY_SOURCES.has(sourceRaw) ? sourceRaw : 'manual';

  const ts = Number(raw.startedAt);
  const startedAt = Number.isFinite(ts) && ts > 0 && ts >= now - MAX_ACTIVITY_AGE_MS && ts <= now + MAX_FUTURE_SKEW_MS
    ? Math.trunc(ts)
    : now;

  // Optional Steam app id: digits only (1–7), anything else is dropped so
  // the field can never smuggle a URL or markup into a client <img src>.
  const appidRaw = String(raw.appid ?? '').trim();
  const appid = /^\d{1,7}$/.test(appidRaw) ? appidRaw : '';

  const cleaned = { name, platform, source, startedAt };
  if (appid) cleaned.appid = appid;
  return cleaned;
}

/** Public copy of a stored activity (already cleaned or not). */
export function publicActivity(activity) {
  return activity ? cleanActivity(activity) : null;
}

/** Stable identity key for "did the activity actually change?" checks. */
export function activityKey(activity) {
  const cleaned = activity ? cleanActivity(activity) : null;
  if (!cleaned) return '';
  const base = `${cleaned.name}|${cleaned.platform}|${cleaned.source}`;
  return cleaned.appid ? `${base}|${cleaned.appid}` : base;
}
