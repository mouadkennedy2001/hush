/**
 * Owner identity for the Admin/Developer badges (site owner: mouad).
 *
 * One server-side source of truth so every surface (feedback replies,
 * public profiles, room presence, server members, the admin panel)
 * agrees on who carries the badges. Badges are ALWAYS computed here on
 * the server from the stored display name / device id — a client can
 * never claim them by sending a `badges` field (presence payloads are
 * built server-side and any client-supplied copy is ignored/overwritten).
 *
 * Identification, in order:
 *  1. If HUSH_OWNER_DEVICE_IDS is set (comma-separated device ids), only
 *     those device ids earn the badges — name matching is disabled.
 *     Use this on a deployment where the owner's device id is known.
 *  2. Otherwise the normalized display name must be one of the owner
 *     aliases below (plus any HUSH_OWNER_NAMES extras). Room guests
 *     carry only a self-chosen display name (no account), so in rooms
 *     the badges are cosmetic by necessity; everywhere a device id or
 *     an admin-panel session exists, the check above is authoritative.
 *     Feedback replies are stricter still: they can only be created by
 *     the authenticated site-admin panel (src/admin.js builds a fresh
 *     trusted object), so a reply's mouad badges cannot be forged.
 */

export const OWNER_DISPLAY_NAME = 'mouad';
export const OWNER_BADGES = Object.freeze(['admin', 'developer']);

const BASE_ALIASES = [
  'mouad',
  'zerouki ahmed mouad',
  'ahmed mouad',
  'زروقي احمد معاذ',
  'احمد معاذ'
];

const DEVICE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

/** Forgiving comparison form: folds case, Arabic letter variants, diacritics. */
export function normalizeOwnerName(value) {
  return String(value ?? '')
    .replace(/[ً-ٰٟ]/g, '') // Arabic diacritics
    .replace(/ـ/g, '') // tatweel
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function ownerAliases(env = process.env) {
  const aliases = new Set(BASE_ALIASES.map(normalizeOwnerName));
  for (const extra of String(env?.HUSH_OWNER_NAMES || '').split(',')) {
    const alias = normalizeOwnerName(extra);
    if (alias) aliases.add(alias);
  }
  return aliases;
}

export function ownerDeviceIds(env = process.env) {
  const ids = new Set();
  for (const raw of String(env?.HUSH_OWNER_DEVICE_IDS || '').split(',')) {
    const id = raw.trim();
    if (DEVICE_ID_RE.test(id)) ids.add(id);
  }
  return ids;
}

export function isOwnerName(name, env = process.env) {
  const normalized = normalizeOwnerName(name);
  return Boolean(normalized) && ownerAliases(env).has(normalized);
}

/**
 * Badges for a person, computed server-side.
 * @param {{name?: string, deviceId?: string, env?: object}} input
 * @returns {string[]} [] or ['admin', 'developer']
 */
export function ownerBadgesFor({ name = '', deviceId = '', env = process.env } = {}) {
  const devices = ownerDeviceIds(env);
  if (devices.size) {
    return deviceId && devices.has(String(deviceId).trim()) ? [...OWNER_BADGES] : [];
  }
  return isOwnerName(name, env) ? [...OWNER_BADGES] : [];
}

export default { OWNER_DISPLAY_NAME, OWNER_BADGES, normalizeOwnerName, ownerAliases, ownerDeviceIds, isOwnerName, ownerBadgesFor };
