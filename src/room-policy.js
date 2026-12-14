/**
 * Smart room admission + media budgets (v15.12).
 *
 * A WebRTC mesh room degrades fast once everyone publishes camera/screen:
 * senders multiply as N*(N-1). The policy therefore keeps the historic
 * publisher budget (MAX_PARTICIPANTS, default 12) but lets later joiners
 * in as spectators — they can chat, listen and watch, and are promoted
 * implicitly only while a publisher slot is free — up to a hard ceiling.
 * Video/screen publisher budgets shrink as the room grows, which is the
 * "smart limits at crowding" behavior: fewer simultaneous cameras, same
 * conversation.
 */

export const ROOM_SPECTATOR_HARD_LIMIT = 48;

export function roomAdmission(currentSize, { publisherLimit = 12, hardLimit = ROOM_SPECTATOR_HARD_LIMIT } = {}) {
  const size = Math.max(0, Math.trunc(Number(currentSize) || 0));
  const publishers = Math.max(1, Math.trunc(Number(publisherLimit) || 12));
  const hard = Math.max(publishers, Math.trunc(Number(hardLimit) || ROOM_SPECTATOR_HARD_LIMIT));
  if (size >= hard) return { ok: false, error: 'room-full', role: null, size, publisherLimit: publishers, hardLimit: hard };
  const role = size < publishers ? 'publisher' : 'spectator';
  return { ok: true, error: null, role, canPublish: role === 'publisher', size, publisherLimit: publishers, hardLimit: hard };
}

export function mediaPolicy(participantCount) {
  const count = Math.max(0, Math.trunc(Number(participantCount) || 0));
  if (count <= 8) return { maxVideoPublishers: 8, maxScreenPublishers: 2, tier: 'small' };
  if (count <= 12) return { maxVideoPublishers: 6, maxScreenPublishers: 1, tier: 'crowded' };
  return { maxVideoPublishers: 4, maxScreenPublishers: 1, tier: 'large' };
}

export function publicRoomPolicy(participantCount, options = {}) {
  const media = mediaPolicy(participantCount);
  return {
    role: participantCount < Math.max(1, Math.trunc(Number(options.publisherLimit) || 12)) ? 'publisher' : 'spectator',
    publisherLimit: Math.max(1, Math.trunc(Number(options.publisherLimit) || 12)),
    hardLimit: options.hardLimit || ROOM_SPECTATOR_HARD_LIMIT,
    maxVideoPublishers: media.maxVideoPublishers,
    maxScreenPublishers: media.maxScreenPublishers,
    tier: media.tier
  };
}
