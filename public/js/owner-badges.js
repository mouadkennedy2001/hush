import { t } from './i18n.js';

// Owner (mouad) Admin/Developer badges — shared client helper.
//
// Trust model: when the server sends a `badges` array on a person object
// (profiles, server members, room/server presence) it is authoritative and
// used as-is (filtered to the two known badges). When no array is present
// (older payloads, purely local name lists), fall back to the same
// forgiving display-name match the server uses, so the chips still show.
// The server always recomputes badges and never trusts a client copy, so
// this fallback can only add the cosmetic chips for a matching name —
// it cannot grant anything.

const KNOWN_BADGES = ['admin', 'developer'];
const BADGE_KEYS = {
  admin: 'owner.adminBadge',
  developer: 'owner.developerBadge'
};

const OWNER_ALIASES = new Set([
  'mouad',
  'zerouki ahmed mouad',
  'ahmed mouad',
  'زروقي احمد معاذ',
  'احمد معاذ'
]);

export function normalizeOwnerName(value) {
  return String(value ?? '')
    .replace(/[ً-ٰٟ]/g, '')
    .replace(/ـ/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function isOwnerName(name) {
  const normalized = normalizeOwnerName(name);
  return Boolean(normalized) && OWNER_ALIASES.has(normalized);
}

/**
 * Badges for a person object ({name|displayName, badges?}).
 * Returns [] or ['admin', 'developer'] (order preserved, deduped).
 */
export function badgesForPerson(person) {
  if (!person || typeof person !== 'object') return [];
  if (Array.isArray(person.badges)) {
    return KNOWN_BADGES.filter((badge) => person.badges.includes(badge));
  }
  const name = person.name || person.displayName || person.author || '';
  return isOwnerName(name) ? [...KNOWN_BADGES] : [];
}

export function createOwnerBadgeChip(badge) {
  const chip = document.createElement('span');
  chip.className = `owner-badge owner-badge--${badge}`;
  chip.textContent = t(BADGE_KEYS[badge] || badge);
  return chip;
}

/**
 * Append badge chips for `person` to `parent`. Returns the chips added.
 * Text is always set with textContent (never innerHTML).
 */
export function appendOwnerBadges(parent, person) {
  if (!parent) return [];
  const chips = badgesForPerson(person).map((badge) => createOwnerBadgeChip(badge));
  for (const chip of chips) parent.append(chip);
  return chips;
}

export default { badgesForPerson, appendOwnerBadges, createOwnerBadgeChip, isOwnerName, normalizeOwnerName };
