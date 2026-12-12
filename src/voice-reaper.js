/**
 * Voice room lifecycle helpers (v15.2).
 *
 * Two kinds of voice spaces exist:
 * - temporary rooms ("Create Room Voice"): never persisted, deleted the
 *   moment the last person leaves (the realtime layer does that inline; the
 *   reaper sweeps up ghost state after a crash or a missed event).
 * - permanent voice channels: persisted channels in a server. They are
 *   deleted after a long idle window so abandoned channels do not clutter a
 *   server forever. Default: 50 hours (2 days + 2 hours), configurable with
 *   HUSH_VOICE_CHANNEL_TTL_MS.
 */

export const DEFAULT_VOICE_CHANNEL_TTL_MS = 50 * 60 * 60 * 1000; // 2d + 2h
export const DEFAULT_VOICE_REAPER_INTERVAL_MS = 5 * 60 * 1000;
export const MIN_VOICE_REAPER_INTERVAL_MS = 10_000;

function positiveMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export function voiceChannelTtlFromEnv(env = process.env) {
  return positiveMs(env?.HUSH_VOICE_CHANNEL_TTL_MS, DEFAULT_VOICE_CHANNEL_TTL_MS);
}

export function voiceReaperIntervalFromEnv(env = process.env) {
  const value = positiveMs(env?.HUSH_VOICE_REAPER_INTERVAL_MS, DEFAULT_VOICE_REAPER_INTERVAL_MS);
  if (value === 0) return 0; // explicit disable
  return Math.max(MIN_VOICE_REAPER_INTERVAL_MS, value);
}

/**
 * Pure decision helper so the TTL rule is unit-testable without timers.
 * @param {object} input
 * @param {boolean} input.occupied anyone inside right now?
 * @param {number|null} input.idleSince when the channel was last observed empty
 * @param {number} input.now current clock
 * @param {number} input.ttlMs idle window before deletion
 */
export function shouldReapVoiceChannel({ occupied, idleSince, now = Date.now(), ttlMs = DEFAULT_VOICE_CHANNEL_TTL_MS } = {}) {
  if (occupied) return false;
  if (idleSince === null || idleSince === undefined) return false;
  if (!Number.isFinite(Number(idleSince))) return false;
  if (!Number.isFinite(Number(now)) || !Number.isFinite(Number(ttlMs))) return false;
  return Number(now) - Number(idleSince) >= Math.max(0, Number(ttlMs));
}

export default {
  DEFAULT_VOICE_CHANNEL_TTL_MS,
  DEFAULT_VOICE_REAPER_INTERVAL_MS,
  MIN_VOICE_REAPER_INTERVAL_MS,
  voiceChannelTtlFromEnv,
  voiceReaperIntervalFromEnv,
  shouldReapVoiceChannel
};
