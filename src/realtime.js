import { randomUUID, createHash } from 'node:crypto';
import {
  cleanMessageText,
  cleanName,
  cleanDeviceType,
  isAllowedReaction,
  isAllowedFloatingReaction,
  normalizeFloatingReaction,
  isValidCode,
  normalizeCode,
  hasPathTraversal
} from './rooms.js';
import {
  MAX_MESSAGE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PARTICIPANTS,
  MAX_VIDEO_UPLOAD_BYTES,
  maxUploadBytesForAttachment,
  MAX_MESSAGES_PER_10S,
  MIN_MESSAGE_INTERVAL_MS,
  SPAM_MUTE_MS,
  MAX_SOCKETS_PER_IP,
  MAX_PARTICIPANTS_PER_IP_PER_ROOM,
  MAX_JOINS_PER_IP_PER_MIN,
  BAN_DEFAULT_MINUTES,
  SOUNDBOARD_SET,
  SOUNDBOARD_MAX_PER_5S
} from './constants.js';
import { hashValue, cleanDeviceId, stripInvisible, spamScore, activeBans } from './security.js';
import { isValidServerId, isValidChannelId, cleanProfilePicture } from './servers.js';
import { cleanAttachmentCrypto, cleanE2eeEnvelope } from './e2ee.js';
import { executeCommand, MAX_REMIND_MS, MIN_REMIND_MS, cleanPlayAttachment } from './commands.js';
import { createSfuManager } from './sfu.js';
import { cleanActivity, publicActivity } from './activity.js';
import {
  DEFAULT_VOICE_CHANNEL_TTL_MS,
  DEFAULT_VOICE_REAPER_INTERVAL_MS,
  shouldReapVoiceChannel,
  voiceChannelTtlFromEnv,
  voiceReaperIntervalFromEnv
} from './voice-reaper.js';
import { HUSH_VERSION } from './constants.js';
import { roomAdmission, mediaPolicy, publicRoomPolicy } from './room-policy.js';
import { ownerBadgesFor } from './owner-identity.js';

const RATE_WINDOW_MS = 5000;
const RATE_MAX = 12;
const REACTION_RATE_MAX = 24;
const TYPING_RATE_MAX = 40;
const PRESENCE_RATE_MAX = 60;
// WebRTC key-exchange relay caps. The server only forwards opaque SDP/ICE.
const E2EE_SIGNAL_RATE_MAX = 80;
const E2EE_SDP_MAX_BYTES = 64 * 1024;
const E2EE_ICE_MAX_BYTES = 4 * 1024;
// SFU signalling caps (v15.3): joins are rare, consumes scale with peers.
const SFU_JOIN_RATE_MAX = 20;
const SFU_TRANSPORT_RATE_MAX = 30;
const SFU_PRODUCE_RATE_MAX = 40;
const SFU_CONSUME_RATE_MAX = 160;
const SFU_RESUME_RATE_MAX = 200;
const PLAY_CONTROL_RATE_MAX = 30;
// "Playing now" updates: clients poll game detection ~every 20s, so a small
// burst budget is plenty and stops activity-flapping abuse.
const ACTIVITY_RATE_MAX = 12;

const channelFor = (code) => `room:${code}`;

function safeAck(ack, payload) {
  if (typeof ack === 'function') ack(payload);
}

function asBoolean(value) {
  return value === true;
}

function publicParticipant(participant) {
  const { ipHash, deviceHash, deviceId, badges: _clientBadges, activity, ...rest } = participant;
  // Badges are always recomputed server-side; any client-supplied copy is dropped.
  // Activity is re-cleaned on the way out so a stored value can never smuggle
  // extra fields (or an oversized name) to other clients.
  return { ...rest, badges: ownerBadgesFor({ name: participant.name, deviceId: participant.deviceId || '' }), activity: publicActivity(activity) };
}

function uniqueName(room, requested) {
  const taken = new Set(
    [...room.participants.values()].map((participant) => participant.name.toLowerCase())
  );
  if (!taken.has(requested.toLowerCase())) return requested;

  const stem = requested.replace(/\s+\(\d+\)$/, '').slice(0, MAX_NAME_LENGTH - 6).trim();
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${stem} (${index})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${requested.slice(0, MAX_NAME_LENGTH - 3)} ${Math.floor(10 + Math.random() * 90)}`;
}

function cleanAttachment(raw, code) {
  if (!raw || typeof raw !== 'object') return null;
  const url = String(raw.url ?? '');
  const prefix = `/uploads/${code}/`;
  if (!url.startsWith(prefix) || hasPathTraversal(url)) return null;

  const name = String(raw.name ?? 'File')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 120) || 'File';
  const size = Number(raw.size);
  if (!Number.isFinite(size) || size < 0 || size > maxUploadBytesForAttachment({ mime: raw.mime, name })) return null;

  return {
    url,
    name,
    size,
    mime: String(raw.mime ?? 'application/octet-stream').slice(0, 100)
  };
}

function allowRateFor(socket, bucket, max) {
  const now = Date.now();
  const hits = socket.data[bucket] ?? [];
  while (hits.length && now - hits[0] > RATE_WINDOW_MS) hits.shift();
  if (hits.length >= max) {
    socket.data[bucket] = hits;
    return false;
  }
  hits.push(now);
  socket.data[bucket] = hits;
  return true;
}

function allowRate(socket) {
  return allowRateFor(socket, 'chatRate', RATE_MAX);
}

function clientIp(socket) {
  // H3: prefer the real socket address. Only trust X-Forwarded-For when we
  // are explicitly behind a proxy (HUSH_TRUST_PROXY=1), otherwise any client
  // can rotate XFF and defeat every IP rate limit / ban.
  if (process.env.HUSH_TRUST_PROXY === '1') {
    const forwarded = String(socket.handshake.headers?.['x-forwarded-for'] || '')
      .split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return socket.handshake.address || 'unknown';
}

export function attachRealtime(io, {
  rooms,
  servers,
  sessions = null,
  maxParticipants = MAX_PARTICIPANTS,
  audit = null,
  guard = null,
  metrics = null,
  version = HUSH_VERSION,
  pingVersion = '1.6.0',
  voiceChannelTtlMs = voiceChannelTtlFromEnv(),
  voiceReaperIntervalMs = voiceReaperIntervalFromEnv(),
  // Integrated mediasoup SFU (v15.3). Injectable for tests; pass `false`
  // to disable it entirely (clients then use the WebRTC mesh fallback).
  sfu: injectedSfu
} = {}) {
  if (!rooms) throw new Error('attachRealtime requires a RoomManager');
  // servers is OPTIONAL: standalone rooms work without it. When provided,
  // the server system is fully separate (its own chat + voice channels).

  // Per-server connection tracking for IP limits. Kept inside this closure
  // (not module globals) so multiple servers in one process — e.g. tests —
  // never share counters, and ipJoins is swept so it cannot grow forever.
  const ipSockets = new Map(); // ipHash -> Set<socketId>
  const ipJoins = new Map(); // ipHash -> number[] timestamps
  let lastJoinSweep = Date.now();

  function trackIpSocket(ipHash, socketId) {
    if (!ipSockets.has(ipHash)) ipSockets.set(ipHash, new Set());
    ipSockets.get(ipHash).add(socketId);
  }
  function untrackIpSocket(ipHash, socketId) {
    const set = ipSockets.get(ipHash);
    if (!set) return;
    set.delete(socketId);
    if (!set.size) ipSockets.delete(ipHash);
  }
  function ipSocketCount(ipHash) {
    return ipSockets.get(ipHash)?.size ?? 0;
  }
  function allowIpJoin(ipHash) {
    const now = Date.now();
    if (now - lastJoinSweep > 60_000) {
      lastJoinSweep = now;
      for (const [key, hits] of ipJoins) {
        const fresh = hits.filter((t) => now - t < 60_000);
        if (fresh.length) ipJoins.set(key, fresh); else ipJoins.delete(key);
      }
    }
    const hits = (ipJoins.get(ipHash) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= MAX_JOINS_PER_IP_PER_MIN) { ipJoins.set(ipHash, hits); return false; }
    hits.push(now); ipJoins.set(ipHash, hits); return true;
  }

  // Per-server online presence: socket ids currently inside each server.
  const serverOnline = new Map(); // serverId -> Map<socketId, {id,name,deviceId}>

  function trackServerOnline(serverId, socketId, info) {
    if (!serverOnline.has(serverId)) serverOnline.set(serverId, new Map());
    serverOnline.get(serverId).set(socketId, info);
  }
  function untrackServerOnline(serverId, socketId) {
    const map = serverOnline.get(serverId);
    if (!map) return;
    map.delete(socketId);
    if (!map.size) serverOnline.delete(serverId);
  }
  function serverOnlineList(serverId, viewerDeviceId) {
    // Socket ids are required for realtime signaling. Return a device id only
    // for the viewer's own socket; member ids identify everyone else.
    return [...(serverOnline.get(serverId)?.values() ?? [])].map((p) => ({
      id: p.id,
      name: p.name,
      pictureUrl: p.pictureUrl || '',
      memberId: p.memberId,
      activity: publicActivity(p.activity),
      badges: ownerBadgesFor({ name: p.name, deviceId: p.deviceId || '' }),
      ...(p.deviceId === viewerDeviceId ? { deviceId: p.deviceId } : {})
    }));
  }
  // Internal only: full records including deviceId for duplicate-device /
  // eviction logic. Never sent to clients.
  function serverOnlineRaw(serverId) {
    return [...(serverOnline.get(serverId)?.values() ?? [])];
  }

  // Voice occupancy: who is inside which voice channel / temp room.
  // serverId -> Map<channelId|roomId, Map<socketId, {id,name}>>
  const voiceOccupancy = new Map();
  const tempOccupancy = new Map();

  function trackVoice(serverId, channelId, socketId, info) {
    if (!channelId) return;
    if (!voiceOccupancy.has(serverId)) voiceOccupancy.set(serverId, new Map());
    const channels = voiceOccupancy.get(serverId);
    if (!channels.has(channelId)) channels.set(channelId, new Map());
    channels.get(channelId).set(socketId, info);
  }
  function untrackVoice(serverId, channelId, socketId) {
    if (!channelId) return;
    const channels = voiceOccupancy.get(serverId);
    if (!channels) return;
    const members = channels.get(channelId);
    if (members) { members.delete(socketId); if (!members.size) channels.delete(channelId); }
    if (!channels.size) voiceOccupancy.delete(serverId);
  }
  function trackTemp(serverId, roomId, socketId, info) {
    if (!roomId) return;
    if (!tempOccupancy.has(serverId)) tempOccupancy.set(serverId, new Map());
    const rooms = tempOccupancy.get(serverId);
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    rooms.get(roomId).set(socketId, info);
  }
  function untrackTemp(serverId, roomId, socketId) {
    if (!roomId) return;
    const rooms = tempOccupancy.get(serverId);
    if (!rooms) return;
    const members = rooms.get(roomId);
    if (members) { members.delete(socketId); if (!members.size) rooms.delete(roomId); }
    if (!rooms.size) tempOccupancy.delete(serverId);
  }
  function voiceOccupancySnapshot(serverId) {
    const out = {};
    for (const [channelId, members] of voiceOccupancy.get(serverId) ?? []) {
      if (members.size) out[channelId] = [...members.values()].map((p) => ({ id: p.id, name: p.name, activity: publicActivity(p.activity), badges: ownerBadgesFor({ name: p.name, deviceId: p.deviceId || '' }) }));
    }
    return out;
  }
  function tempOccupancySnapshot(serverId) {
    const out = {};
    for (const [roomId, members] of tempOccupancy.get(serverId) ?? []) {
      if (members.size) out[roomId] = [...members.values()].map((p) => ({ id: p.id, name: p.name, activity: publicActivity(p.activity), badges: ownerBadgesFor({ name: p.name, deviceId: p.deviceId || '' }) }));
    }
    return out;
  }
  function emitVoiceOccupancy(serverId) {
    try {
      io.to(`server:${serverId}`).emit('server:voice:occupancy', {
        voiceOccupancy: voiceOccupancySnapshot(serverId),
        tempOccupancy: tempOccupancySnapshot(serverId)
      });
    } catch { /* ignore */ }
  }

  // Ephemeral voice sub-rooms inside a server ("Create Room Voice").
  // Never persisted: the room vanishes when its last person leaves.
  // Only the creatorDeviceId may rename (or close) it.
  const tempRooms = new Map(); // serverId -> Map<roomId, {id,name,creatorDeviceId,creatorName,createdAt, members:Set<socketId>}>
  const tempChannelFor = (serverId, roomId) => `server:${serverId}:temp:${roomId}`;
  const MAX_TEMP_ROOMS = 10;

  function listTempRooms(serverId) {
    const map = tempRooms.get(serverId);
    if (!map) return [];
    return [...map.values()].map((r) => {
      const occupants = tempOccupancy.get(serverId)?.get(r.id);
      return {
        id: r.id, name: r.name,
        creatorName: r.creatorName,
        memberCount: r.members.size, createdAt: r.createdAt,
        // Names inside so the channel list can show who is there.
        members: occupants ? [...occupants.values()].map((p) => ({ id: p.id, name: p.name, activity: publicActivity(p.activity) })) : []
      };
    });
  }
  function emitTempRooms(serverId) {
    io.to(`server:${serverId}`).emit('server:tempRooms:updated', { tempRooms: listTempRooms(serverId) });
  }

  function clearServerRuntime(serverId) {
    // M4: server delete must clear tempRooms + presence too, not just data.
    for (const key of [...serverPlayStates.keys()]) {
      if (key.startsWith(`${serverId}:`)) serverPlayStates.delete(key);
    }
    try {
      const prefix = `server:${serverId}:`;
      for (const scopeId of [...(sfu?.rooms?.keys?.() || [])]) {
        if (!scopeId.startsWith(prefix)) continue;
        const room = sfu.rooms.get(scopeId);
        for (const peerId of [...(room?.peers?.keys?.() || [])]) {
          try { sfu.removePeer(scopeId, peerId); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    try { tempRooms.delete(serverId); } catch { /* ignore */ }
    try { serverOnline.delete(serverId); } catch { /* ignore */ }
    try { voiceOccupancy.delete(serverId); } catch { /* ignore */ }
    try { tempOccupancy.delete(serverId); } catch { /* ignore */ }
    try { voiceIdleSince.delete(serverId); } catch { /* ignore */ }
    try { io.to(`server:${serverId}`).emit('server:tempRooms:updated', { tempRooms: [] }); } catch { /* ignore */ }
    try { io.to(`server:${serverId}`).emit('server:voice:occupancy', { voiceOccupancy: {}, tempOccupancy: {} }); } catch { /* ignore */ }
  }

  /* -------- v15.2: audit + command plumbing shared by rooms and servers -------- */

  const auditLog = audit && typeof audit.record === 'function' ? audit : null;
  const reminderTimers = new Set();

  /* -------- v15.3: integrated SFU + /play state --------
   * SFU scope ids double as socket.io room names:
   *   room:<code> | server:<id>:voice:<channelId> | server:<id>:temp:<roomId>
   * Producer create/close fan out to everyone else in the scope. */
  const sfu = injectedSfu === false
    ? null
    : (injectedSfu || createSfuManager({
        onProducerCreated(scopeId, peerId, producer) {
          try {
            io.to(scopeId).except(peerId).emit('sfu:new-producer', {
              peerId,
              producerId: producer.id,
              kind: producer.kind,
              appData: producer.appData || {}
            });
          } catch { /* ignore */ }
        },
        onProducerClosed(scopeId, peerId, producerId) {
          try { io.to(scopeId).emit('sfu:producer-closed', { peerId, producerId }); } catch { /* ignore */ }
        }
      }));

  // Active /play playback per room code / per server+text-channel.
  const roomPlayStates = new Map();
  const serverPlayStates = new Map();

  function publicPlayState(state) {
    return state ? { ...state } : null;
  }

  function startPlayState({ store, key, play, byName, bySocketId, channelId = '', publishAsCamera = false }) {
    const state = {
      id: randomUUID(),
      source: play.source || 'url',
      kind: play.kind || 'file',
      url: play.url,
      ...(play.name ? { name: play.name } : {}),
      ...(play.mime ? { mime: play.mime } : {}),
      ...(play.youtubeId ? { youtubeId: play.youtubeId } : {}),
      byName: String(byName || '').slice(0, 32),
      bySocketId,
      channelId,
      publishAsCamera: Boolean(publishAsCamera),
      startedAt: Date.now()
    };
    store.set(key, state);
    return state;
  }

  function stopPlayState(store, key, id = '') {
    const state = store.get(key);
    if (!state) return null;
    if (id && state.id !== id) return null;
    store.delete(key);
    return state;
  }

  const PLAY_CONTROL_ACTIONS = new Set(['play', 'pause', 'seek', 'back', 'forward']);

  function recordAudit(event = {}) {
    // Auditing is best-effort: a broken log must never break chat.
    try { auditLog?.record(event); } catch { /* ignore */ }
  }

  function guardSnapshot() {
    try {
      const stats = guard && typeof guard.stats === 'function' ? guard.stats() : null;
      if (!stats) return { mode: 'off', inspected: 0, scanned: 0, blocked: 0, skipped: 0 };
      return stats;
    } catch {
      return { mode: 'off', inspected: 0, scanned: 0, blocked: 0, skipped: 0 };
    }
  }

  function commandLanguage(value) {
    return String(value || '').toLowerCase().startsWith('ar') ? 'ar' : 'en';
  }

  function roomCommandContext(room) {
    const people = [...room.participants.values()].map((person) => ({
      name: person.name,
      isHost: room.hostId === person.id,
      micOn: Boolean(person.micOn)
    }));
    people.push({ name: 'Hush Guard', isGuard: true });
    return {
      stats: {
        name: room.name || room.code,
        people: room.participants.size + 1,
        messages: Array.isArray(room.messages) ? room.messages.length : 0,
        createdAt: room.createdAt
      },
      people,
      guard: guardSnapshot(),
      invite: { code: room.code },
      audit: auditLog ? auditLog.list({ roomCode: room.code, limit: 30 }) : [],
      version,
      pingVersion
    };
  }

  function serverCommandContext(server, deviceId) {
    const online = serverOnlineList(server.id, deviceId);
    const people = online.map((person) => ({ name: person.name, isHost: false, micOn: false }));
    people.push({ name: 'Hush Guard', isGuard: true });
    for (const members of Object.values(voiceOccupancySnapshot(server.id))) {
      for (const member of members) {
        const match = people.find((person) => person.name === member.name);
        if (match) match.micOn = true;
      }
    }
    return {
      stats: {
        name: server.name,
        people: online.length + 1,
        messages: 0,
        channels: server.channels.length,
        createdAt: server.createdAt
      },
      people,
      guard: guardSnapshot(),
      invite: { code: server.inviteCode, link: '' },
      audit: auditLog ? auditLog.list({ serverId: server.id, limit: 30 }) : [],
      version,
      pingVersion
    };
  }

  function roomSystemMessage(text, extra = {}) {
    return {
      id: randomUUID(),
      type: 'text',
      text: String(text ?? '').slice(0, 2000),
      authorId: 'hush-guard',
      authorName: 'Hush Guard',
      authorPictureUrl: '',
      authorDeviceType: 'shield',
      createdAt: Date.now(),
      reactions: {},
      isGuard: true,
      ...extra
    };
  }

  function serverSystemMessage(channelId, text, extra = {}) {
    return {
      id: randomUUID(),
      type: 'text',
      text: String(text ?? '').slice(0, 2000),
      attachment: null,
      authorId: 'hush-guard',
      authorDeviceId: 'hush-guard',
      authorName: 'Hush Guard',
      authorPictureUrl: '',
      createdAt: Date.now(),
      reactions: {},
      channelId,
      replyTo: null,
      isGuard: true,
      ...extra
    };
  }

  // A reply quote carries only public metadata: author, a short plaintext
  // preview when the source is public, the E2EE envelope when it is
  // encrypted (the client decrypts the quote), and whether an attachment
  // was present. The replied-to file itself is resolved server-side for
  // `/play` — encrypted server attachments are never playable here because
  // the server only holds ciphertext and its real name/mime are hidden.
  function replyQuoteFrom(source) {
    if (!source) return null;
    const origin = source.forwardedFrom || source;
    const sourceE2ee = cleanE2eeEnvelope(origin.e2ee || source.e2ee);
    const attachment = origin.attachment || source.attachment || null;
    return {
      messageId: source.id,
      authorName: String(origin.authorName || source.authorName || '').slice(0, 32),
      text: sourceE2ee ? '' : String(origin.text ?? source.text ?? '').slice(0, 240),
      ...(sourceE2ee ? { e2ee: sourceE2ee } : {}),
      ...(attachment ? { hasAttachment: true, attachmentName: String(attachment.name || '').slice(0, 120) } : {})
    };
  }

  function playAttachmentFrom(source) {
    if (!source) return null;
    const attachment = source.attachment || source.forwardedFrom?.attachment || null;
    if (!attachment || attachment.e2ee) return null;
    return cleanPlayAttachment(attachment);
  }

  function commandMessageExtra(outcome, replyTo, playState) {
    const extra = {};
    if (outcome?.playUrl) extra.playUrl = outcome.playUrl;
    if (outcome?.play) extra.play = outcome.play;
    if (outcome?.commandFx) extra.commandFx = outcome.commandFx;
    if (replyTo) extra.replyTo = replyTo;
    if (playState) extra.playState = publicPlayState(playState);
    return extra;
  }

  /**
   * Schedule a /remind timer. Reminders are best-effort: if the room/server
   * disappeared before the deadline the timer simply does nothing.
   */
  function scheduleReminder({ roomCode = null, serverId = null, channelId = null, dueAt, text, by = '' }) {
    // v15.24 review: floor at MIN_REMIND_MS (defense in depth beside the
    // parseDuration clamp) and cap live timers so /remind spam cannot grow
    // the timer set without bound.
    if (reminderTimers.size >= 1000) return null;
    const delay = Math.max(MIN_REMIND_MS, Math.min(MAX_REMIND_MS, Number(dueAt) - Date.now() || 0));
    const timer = setTimeout(() => {
      reminderTimers.delete(timer);
      const line = `⏰ ${by ? `${by}, ` : ''}${String(text || '').slice(0, 300)}`;
      try {
        if (roomCode) {
          const room = typeof rooms.get === 'function' ? rooms.get(roomCode) : null;
          if (room) {
            const message = roomSystemMessage(line);
            Promise.resolve(rooms.addMessage(room, message))
              .then(() => io.to(channelFor(room.code)).emit('chat:message', message))
              .catch(() => {});
          }
        } else if (serverId && channelId) {
          const fresh = servers && typeof servers.get === 'function' ? servers.get(serverId) : null;
          if (fresh) {
            const message = serverSystemMessage(channelId, line);
            Promise.resolve(servers.addMessage(serverId, channelId, message))
              .then(() => io.to(`server:${serverId}`).emit('server:chat:message', servers.publicMessage(message, '')))
              .catch(() => {});
          }
        }
      } catch { /* a timer must never throw */ }
      recordAudit({ type: 'command.remind.fired', actor: by || 'system', detail: line, roomCode, serverId });
    }, delay);
    timer.unref?.();
    reminderTimers.add(timer);
    return timer;
  }

  /* -------- v15.2: voice lifecycle reaper -------- */

  // serverId -> Map<channelId, timestamp when the channel was first seen empty>
  const voiceIdleSince = new Map();
  let reaperTimer = null;

  async function reapVoiceChannels() {
    if (!servers) return { tempRooms: 0, channels: 0 };
    const now = Date.now();
    let tempDeleted = 0;
    let channelsDeleted = 0;
    const touchedServers = new Set();

    // Ghost temporary rooms: a room with no members must vanish. The inline
    // leave handlers already do this; the reaper catches missed events.
    for (const [serverId, map] of [...tempRooms]) {
      for (const [roomId, room] of [...map]) {
        if (room.members.size > 0) continue;
        map.delete(roomId);
        tempDeleted += 1;
        touchedServers.add(serverId);
        try { io.to(`server:${serverId}`).emit('server:tempRoom:deleted', { roomId, reason: 'empty' }); } catch { /* ignore */ }
        recordAudit({ type: 'voice.temp-room.reaped', actor: 'system', serverId, detail: room.name });
      }
      if (!map.size) tempRooms.delete(serverId);
    }

    // Permanent voice channels: delete after the configured idle window.
    if (voiceChannelTtlMs > 0) {
      for (const server of servers.list()) {
        if (!server) continue;
        const occupiedChannels = voiceOccupancy.get(server.id);
        let idle = voiceIdleSince.get(server.id);
        for (const channel of server.channels) {
          if (channel.type !== 'voice') continue;
          const occupied = Boolean(occupiedChannels?.get(channel.id)?.size);
          if (occupied) {
            idle?.delete(channel.id);
            continue;
          }
          if (!idle) { idle = new Map(); voiceIdleSince.set(server.id, idle); }
          if (!idle.has(channel.id)) { idle.set(channel.id, now); continue; }
          if (!shouldReapVoiceChannel({ occupied: false, idleSince: idle.get(channel.id), now, ttlMs: voiceChannelTtlMs })) continue;
          const removed = await servers.deleteChannel(server.id, channel.id, server.ownerDeviceId);
          if (!removed) continue;
          idle.delete(channel.id);
          channelsDeleted += 1;
          touchedServers.add(server.id);
          recordAudit({
            type: 'voice.channel.reaped',
            actor: 'system',
            serverId: server.id,
            detail: `${removed.name} removed after ${Math.round(voiceChannelTtlMs / 3_600_000)}h with no occupants`
          });
          try {
            const latest = servers.get(server.id) || server;
            io.to(`server:${server.id}`).emit('server:channels:updated', { server: servers.broadcastSummary(latest) });
          } catch { /* ignore */ }
        }
        if (idle && !idle.size) voiceIdleSince.delete(server.id);
      }
    }

    for (const serverId of touchedServers) {
      try { io.to(`server:${serverId}`).emit('server:tempRooms:updated', { tempRooms: listTempRooms(serverId) }); } catch { /* ignore */ }
      try { emitVoiceOccupancy(serverId); } catch { /* ignore */ }
    }

    return { tempRooms: tempDeleted, channels: channelsDeleted };
  }

  io.on('connection', (socket) => {
    const ipHash = hashValue(clientIp(socket), 'ip');
    socket.data.ipHash = ipHash;

    if (ipSocketCount(ipHash) >= MAX_SOCKETS_PER_IP) {
      socket.emit('room:error', { error: 'too-many-connections' });
      socket.disconnect(true);
      return;
    }
    trackIpSocket(ipHash, socket.id);

    let membership = null;
    let serverMembership = null; // { server, participant, deviceId, voiceChannelId, tempRoomId }
    const serverChannelFor = (id) => `server:${id}`;
    const voiceChannelFor = (id, channelId) => `server:${id}:voice:${channelId}`;

    function isHost() {
      return membership && membership.room.hostId === socket.id;
    }

    function leaveServer() {
      if (!serverMembership) return;
      const { server, participant, voiceChannelId, tempRoomId } = serverMembership;
      try { sfu?.removePeerEverywhere?.(socket.id); } catch { /* ignore */ }
      serverMembership = null;
      socket.data.serverId = null;
      socket.data.serverVoiceChannelId = null;
      socket.data.serverTempRoomId = null;
      socket.data.serverDeviceId = null;
      untrackServerOnline(server.id, socket.id);
      if (voiceChannelId) {
        untrackVoice(server.id, voiceChannelId, socket.id);
        socket.to(voiceChannelFor(server.id, voiceChannelId)).emit('server:peer:left', { id: participant.id, name: participant.name });
        socket.leave(voiceChannelFor(server.id, voiceChannelId));
      }
      if (tempRoomId) {
        untrackTemp(server.id, tempRoomId, socket.id);
        const peerRoom = tempRooms.get(server.id)?.get(tempRoomId);
        if (peerRoom) {
          socket.to(tempChannelFor(server.id, tempRoomId)).emit('server:peer:left', { id: participant.id, name: participant.name });
          socket.leave(tempChannelFor(server.id, tempRoomId));
          peerRoom.members.delete(socket.id);
          if (peerRoom.members.size === 0) {
            tempRooms.get(server.id)?.delete(tempRoomId);
            if (!tempRooms.get(server.id)?.size) tempRooms.delete(server.id);
            io.to(serverChannelFor(server.id)).emit('server:tempRoom:deleted', { roomId: tempRoomId, reason: 'empty' });
            recordAudit({ type: 'voice.temp-room.deleted', actor: participant.name, serverId: server.id, detail: peerRoom.name });
          }
        }
      }
      socket.to(serverChannelFor(server.id)).emit('server:peer:left', { id: participant.id, name: participant.name });
      socket.leave(serverChannelFor(server.id));
      emitTempRooms(server.id);
      emitVoiceOccupancy(server.id);
    }

    function leaveServerVoice() {
      if (!serverMembership?.voiceChannelId) return;
      const { server, participant, voiceChannelId } = serverMembership;
      try { sfu?.removePeer?.(voiceChannelFor(server.id, voiceChannelId), socket.id); } catch { /* ignore */ }
      serverMembership.voiceChannelId = null;
      socket.data.serverVoiceChannelId = null;
      untrackVoice(server.id, voiceChannelId, socket.id);
      socket.to(voiceChannelFor(server.id, voiceChannelId)).emit('server:peer:left', { id: participant.id, name: participant.name });
      socket.leave(voiceChannelFor(server.id, voiceChannelId));
      emitVoiceOccupancy(server.id);
    }

    function leaveServerTempRoom() {
      if (!serverMembership?.tempRoomId) return false;
      const { server, participant, tempRoomId } = serverMembership;
      try { sfu?.removePeer?.(tempChannelFor(server.id, tempRoomId), socket.id); } catch { /* ignore */ }
      serverMembership.tempRoomId = null;
      socket.data.serverTempRoomId = null;
      untrackTemp(server.id, tempRoomId, socket.id);
      const room = tempRooms.get(server.id)?.get(tempRoomId);
      socket.to(tempChannelFor(server.id, tempRoomId)).emit('server:peer:left', { id: participant.id, name: participant.name });
      socket.leave(tempChannelFor(server.id, tempRoomId));
      if (room) {
        room.members.delete(socket.id);
        if (room.members.size === 0) {
          tempRooms.get(server.id)?.delete(tempRoomId);
          if (!tempRooms.get(server.id)?.size) tempRooms.delete(server.id);
          io.to(serverChannelFor(server.id)).emit('server:tempRoom:deleted', { roomId: tempRoomId, reason: 'empty' });
          recordAudit({ type: 'voice.temp-room.deleted', actor: participant.name, serverId: server.id, detail: room.name });
        }
      }
      emitTempRooms(server.id);
      emitVoiceOccupancy(server.id);
      return true;
    }

    function leave() {
      if (!membership) return;
      const { room, participant } = membership;
      try { sfu?.removePeer?.(channelFor(room.code), socket.id); } catch { /* ignore */ }
      membership = null;
      socket.data.roomCode = null;
      room.participants.delete(participant.id);
      if (!room.participants.size) roomPlayStates.delete(room.code);
      rooms.touch(room);
      // Custom soundboard is per-session: the last person leaving
      // deletes the room's custom sounds completely (files + metadata).
      if (room.participants.size === 0 && (room.customSounds || []).length) {
        rooms.purgeCustomSounds(room).catch(() => {});
      }
      // Host transfer: oldest remaining participant becomes host
      if (room.hostId === participant.id) {
        const next = [...room.participants.values()].sort((a, b) => (a.joinedAt ?? 0) - (b.joinedAt ?? 0))[0];
        room.hostId = next ? next.id : null;
        if (next) {
          io.to(channelFor(room.code)).emit('admin:host', { hostId: next.id, hostName: next.name });
          // Host is in-memory only (no disk write on leave) to avoid save races on shutdown.
        }
      }
      socket.to(channelFor(room.code)).emit('peer:left', {
        id: participant.id,
        name: participant.name
      });
      socket.leave(channelFor(room.code));
    }

    /* -------- v15.3: SFU scope + reply/play command helpers -------- */

    function currentSfuScope() {
      if (membership) return channelFor(membership.room.code);
      if (!serverMembership) return null;
      if (serverMembership.tempRoomId) return tempChannelFor(serverMembership.server.id, serverMembership.tempRoomId);
      if (serverMembership.voiceChannelId) return voiceChannelFor(serverMembership.server.id, serverMembership.voiceChannelId);
      return null;
    }

    function roomReplyResolution(replyToId) {
      if (!replyToId || !membership) return { replyTo: null, playAttachment: null, replyMessageId: '', replyText: '' };
      const source = membership.room.messages.find((message) => message.id === String(replyToId));
      if (!source) return { missing: true };
      const replyTo = replyQuoteFrom(source);
      return {
        replyTo,
        playAttachment: playAttachmentFrom(source),
        replyMessageId: source.id || '',
        replyText: replyTo?.text || ''
      };
    }

    async function serverReplyResolution(serverId, channelId, replyToId) {
      if (!replyToId) return { replyTo: null, playAttachment: null, replyMessageId: '', replyText: '' };
      let source;
      try {
        source = await servers.findMessage(serverId, channelId, String(replyToId));
      } catch (error) {
        console.error('server:reply lookup failed', error);
        return { error: 'send-failed' };
      }
      if (!source) return { missing: true };
      const replyTo = replyQuoteFrom(source);
      return {
        replyTo,
        playAttachment: playAttachmentFrom(source),
        replyMessageId: source.id || '',
        replyText: replyTo?.text || ''
      };
    }

    async function executeRoomCommand(payload = {}, ack) {
      const { room, participant } = membership;
      const text = String(payload.text ?? '').slice(0, 400);
      if (!text.startsWith('/')) return safeAck(ack, { ok: false, error: 'not-a-command' });
      const resolved = roomReplyResolution(payload.replyToId);
      if (resolved.missing) return safeAck(ack, { ok: false, error: 'message-not-found' });
      const outcome = executeCommand({
        text,
        scope: 'room',
        lang: commandLanguage(payload.lang),
        selfName: participant.name,
        isStaff: isHost(),
        context: {
          ...roomCommandContext(room),
          playAttachment: resolved.playAttachment || undefined,
          replyMessageId: resolved.replyMessageId || '',
          replyText: resolved.replyText || ''
        }
      });
      if (!outcome) return safeAck(ack, { ok: false, error: 'not-a-command' });
      recordAudit({
        type: 'command.used',
        actor: participant.name,
        detail: `/${outcome.name}${outcome.ok ? '' : ` (${outcome.error})`}`,
        roomCode: room.code,
        ipHash
      });
      if (outcome.action === 'clear') {
        return safeAck(ack, { ok: true, command: outcome.name, action: 'clear', text: outcome.text });
      }
      if (outcome.action === 'remind') {
        scheduleReminder({ roomCode: room.code, dueAt: outcome.remindAt, text: outcome.remindText, by: outcome.remindBy });
      }
      let playState = null;
      if (outcome.ok && outcome.play) {
        playState = startPlayState({
          store: roomPlayStates,
          key: room.code,
          play: outcome.play,
          byName: participant.name,
          bySocketId: socket.id,
          publishAsCamera: outcome.play.kind !== 'youtube'
        });
      }
      try {
        const guardMessage = roomSystemMessage(outcome.text, commandMessageExtra(outcome, resolved.replyTo, playState));
        await rooms.addMessage(room, guardMessage);
        io.to(channelFor(room.code)).emit('chat:message', guardMessage);
        if (playState) io.to(channelFor(room.code)).emit('media:play', publicPlayState(playState));
        return safeAck(ack, {
          ok: true,
          id: guardMessage.id,
          createdAt: guardMessage.createdAt,
          command: outcome.name,
          text: outcome.text,
          ...(outcome.clientAction ? { action: outcome.action, clientAction: outcome.clientAction } : {}),
          ...(playState ? { playState: publicPlayState(playState) } : {})
        });
      } catch (error) {
        console.error('room:command failed', error);
        return safeAck(ack, { ok: false, error: 'send-failed' });
      }
    }

    async function executeServerCommand(payload = {}, ack, fresh, channelId) {
      const { deviceId, participant } = serverMembership;
      const text = String(payload.text ?? '').slice(0, 400);
      if (!text.startsWith('/')) return safeAck(ack, { ok: false, error: 'not-a-command' });
      const resolved = await serverReplyResolution(fresh.id, channelId, payload.replyToId);
      if (resolved.error) return safeAck(ack, { ok: false, error: resolved.error });
      if (resolved.missing) return safeAck(ack, { ok: false, error: 'message-not-found' });
      const outcome = executeCommand({
        text,
        scope: 'server',
        lang: commandLanguage(payload.lang),
        selfName: participant.name,
        isStaff: servers.hasPermission(fresh, deviceId, 'moderate_members'),
        context: {
          ...serverCommandContext(fresh, deviceId),
          playAttachment: resolved.playAttachment || undefined,
          replyMessageId: resolved.replyMessageId || '',
          replyText: resolved.replyText || ''
        }
      });
      if (!outcome) return safeAck(ack, { ok: false, error: 'not-a-command' });
      recordAudit({
        type: 'command.used',
        actor: participant.name,
        detail: `/${outcome.name}${outcome.ok ? '' : ` (${outcome.error})`}`,
        serverId: fresh.id
      });
      if (outcome.action === 'clear') {
        return safeAck(ack, { ok: true, command: outcome.name, action: 'clear', text: outcome.text });
      }
      if (outcome.action === 'remind') {
        scheduleReminder({ serverId: fresh.id, channelId, dueAt: outcome.remindAt, text: outcome.remindText, by: outcome.remindBy });
      }
      const playKey = `${fresh.id}:${channelId}`;
      let playState = null;
      if (outcome.ok && outcome.play) {
        playState = startPlayState({
          store: serverPlayStates,
          key: playKey,
          play: outcome.play,
          byName: participant.name,
          bySocketId: socket.id,
          channelId,
          publishAsCamera: outcome.play.kind !== 'youtube'
        });
      }
      try {
        const guardMessage = serverSystemMessage(channelId, outcome.text, commandMessageExtra(outcome, resolved.replyTo, playState));
        await servers.addMessage(fresh.id, channelId, guardMessage);
        const roomChan = serverChannelFor(fresh.id);
        io.to(roomChan).except(socket.id).emit('server:chat:message', servers.publicMessage(guardMessage, ''));
        socket.emit('server:chat:message', servers.publicMessage(guardMessage, deviceId));
        if (playState) io.to(roomChan).emit('server:media:play', publicPlayState(playState));
        return safeAck(ack, {
          ok: true,
          id: guardMessage.id,
          createdAt: guardMessage.createdAt,
          command: outcome.name,
          text: outcome.text,
          ...(outcome.clientAction ? { action: outcome.action, clientAction: outcome.clientAction } : {}),
          ...(playState ? { playState: publicPlayState(playState) } : {})
        });
      } catch (error) {
        console.error('server:command failed', error);
        return safeAck(ack, { ok: false, error: 'send-failed' });
      }
    }

    socket.on('room:join', async (payload = {}, ack) => {
      try {
        if (!allowRateFor(socket, 'joinRate', 10)) {
          return safeAck(ack, { ok: false, error: 'rate-limited' });
        }
        if (!allowIpJoin(ipHash)) {
          return safeAck(ack, { ok: false, error: 'rate-limited' });
        }
        // Validate BEFORE leaving the current room (a failed join must not
        // eject you — same pattern as server:join).
        const code = normalizeCode(payload.code);
        if (!isValidCode(code)) {
          return safeAck(ack, { ok: false, error: 'invalid-code' });
        }

        const room = await rooms.getOrCreate(code);

        // Ban check (device + ip). deviceId is expected (real clients always
        // send it); falling back to socket.id keeps old clients/tests working
        // but those joins get a fresh identity — IP ban still applies.
        const rawDevice = cleanDeviceId(payload.deviceId);
        const deviceHash = rawDevice ? hashValue(rawDevice, 'device') : hashValue(socket.id, 'device');
        socket.data.deviceHash = deviceHash;
        const bans = activeBans(room.banned);
        const banned = bans.find((b) => b.deviceHash === deviceHash || b.ipHash === ipHash);
        if (banned) {
          return safeAck(ack, { ok: false, error: 'banned', until: banned.until ?? null, reason: banned.reason || '' });
        }

        // Site-admin close (v15.15): reversible, history preserved, no joins.
        if (room.adminClosed === true) {
          return safeAck(ack, { ok: false, error: 'room-closed', adminClosed: true });
        }

        // Password gate (v15): rooms may carry a scrypt password hash. The
        // client sends the password (or the one it remembered for this room)
        // in the join payload; wrong/missing -> error and NO membership, NO
        // history, NO participant list. Attempts are throttled per socket
        // (scrypt is deliberately expensive — see passwordRate bucket).
        if (rooms.hasPassword(room)) {
          if (!allowRateFor(socket, 'passwordRate', 6)) {
            return safeAck(ack, { ok: false, error: 'rate-limited' });
          }
          const supplied = String(payload.password ?? '');
          const ok = await rooms.verifyPassword(room, supplied);
          if (!ok) {
            // 'wrong-password' lets the UI keep the typed value; a client
            // that sent nothing gets 'password-required' to show the gate.
            return safeAck(ack, {
              ok: false,
              error: supplied ? 'wrong-password' : 'password-required',
              passwordRequired: true
            });
          }
        }

        // v15.12 smart admission: publisher slots stay capped (mesh cost),
        // later joiners attend as spectators up to the hard ceiling.
        const admission = roomAdmission(room.participants.size, { publisherLimit: maxParticipants });
        if (!admission.ok) {
          try { metrics?.record?.('room.join_rejected', { code: 'room-full', size: admission.size }); } catch { /* ignore */ }
          return safeAck(ack, { ok: false, error: 'room-full', policy: publicRoomPolicy(room.participants.size, { publisherLimit: maxParticipants }) });
        }
        try { metrics?.record?.('room.joined', { role: admission.role, size: admission.size }); } catch { /* ignore */ }

        const requestedKid = String(payload.e2eeKid || '');
        if (!room.e2ee?.enabled && requestedKid) await rooms.enableE2ee(room, requestedKid);

        // Validated: now leave the previous room.
        leave();

        // Anti multi-account from same device: one slot per device per room.
        // If same device already in room on another socket, disconnect the old one.
        for (const p of room.participants.values()) {
          if (p.deviceHash === deviceHash && p.id !== socket.id) {
            const oldSocket = io.sockets.sockets.get(p.id);
            if (oldSocket) {
              oldSocket.emit('room:error', { error: 'duplicate-device' });
              oldSocket.disconnect(true);
            }
            room.participants.delete(p.id);
          }
        }

        // Per-IP per-room cap applies to PUBLISHERS (anti multi-account
        // flooding of media slots). Spectators (v15.12) are cheap —
        // chat/listen only — so they ride the hard room ceiling and the
        // per-IP join rate limit instead.
        const sameIpPublishers = [...room.participants.values()].filter((p) => p.ipHash === ipHash && p.role !== 'spectator').length;
        if (admission.canPublish && sameIpPublishers >= MAX_PARTICIPANTS_PER_IP_PER_ROOM) {
          return safeAck(ack, { ok: false, error: 'too-many-from-device' });
        }

        const requestedName = cleanName(stripInvisible(payload.name));
        const participant = {
          id: socket.id,
          name: uniqueName(room, requestedName),
          micOn: false,
          cameraOn: false,
          screenOn: false,
          handRaised: false,
          joinedAt: Date.now(),
          // Client-declared device class ('phone' | 'pc' | 'tablet', '').
          deviceType: cleanDeviceType(payload.deviceType),
          // "Playing now" reported by the desktop app on join (null on web).
          activity: cleanActivity(payload.activity),
          pictureUrl: cleanProfilePicture(payload.pictureUrl, rawDevice),
          deviceHash,
          ipHash,
          role: admission.role,
          canPublish: admission.canPublish
        };

        const isFirst = room.participants.size === 0;
        room.participants.set(socket.id, participant);
        if (isFirst || !room.hostId || !room.participants.has(room.hostId)) {
          room.hostId = socket.id;
        }
        rooms.touch(room);
        membership = { room, participant };
        socket.data.roomCode = code;
        socket.data.chatHistory = [];
        socket.data.lastChatAt = 0;
        socket.data.spamStrikes = 0;
        socket.data.mutedUntil = 0;

        socket.join(channelFor(code));
        socket.to(channelFor(code)).emit('peer:joined', {
          participant: publicParticipant(participant)
        });

        const guardParticipant = { id: 'hush-guard', name: 'Hush Guard', micOn: false, cameraOn: false, screenOn: false, handRaised: false, deafened: false, joinedAt: 0, deviceType: 'shield', pictureUrl: '', isGuard: true };
        safeAck(ack, {
          ok: true,
          role: participant.role,
          canPublish: participant.canPublish,
          policy: publicRoomPolicy(room.participants.size, { publisherLimit: maxParticipants }),
          self: { id: participant.id, name: participant.name, isHost: room.hostId === socket.id, role: participant.role, canPublish: participant.canPublish, badges: ownerBadgesFor({ name: participant.name }) },
          hostId: room.hostId,
          isHost: room.hostId === socket.id,
          room: {
            code,
            name: room.name ?? '',
            e2ee: room.e2ee ?? { enabled: false, kid: '' },
            hasPassword: rooms.hasPassword(room),
            participants: [...room.participants.values().map(publicParticipant), guardParticipant],
            messages: room.messages,
            pinnedMessageId: room.pinnedMessageId ?? null,
            customSounds: room.customSounds ?? [],
            playState: publicPlayState(roomPlayStates.get(code))
          },
          playState: publicPlayState(roomPlayStates.get(code))
        });
      } catch (error) {
        console.error('room:join failed', error);
        safeAck(ack, { ok: false, error: 'join-failed' });
      }
    });

    // PING OP v1.0 owns `ping:request` (attached in src/app.js via
    // PING OP/src/server.js). Kept as a no-op comment so old clients keep
    // working — the library handler echoes { t, seq, serverTime, op, version }.
    socket.on('room:leave', () => leave());
    socket.on('server:leave', () => leaveServer());
    socket.on('disconnect', () => { leave(); leaveServer(); try { sfu?.removePeerEverywhere?.(socket.id); } catch { /* ignore */ } untrackIpSocket(ipHash, socket.id); });

    /* -------- Admin: kick / ban / unban / disconnect / transfer / deleteAny -------- */
    function requireHost(targetId, ack) {
      if (!membership) { safeAck(ack, { ok: false, error: 'not-in-room' }); return null; }
      if (!isHost()) { safeAck(ack, { ok: false, error: 'not-admin' }); return null; }
      const target = membership.room.participants.get(targetId);
      if (!target) { safeAck(ack, { ok: false, error: 'user-not-found' }); return null; }
      if (targetId === socket.id) { safeAck(ack, { ok: false, error: 'cannot-target-self' }); return null; }
      return target;
    }

    socket.on('admin:kick', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const target = requireHost(String(payload.targetId || ''), ack);
      if (!target) return;
      const { room } = membership;
      const targetSocket = io.sockets.sockets.get(target.id);
      io.to(channelFor(room.code)).emit('admin:action', { type: 'kick', targetId: target.id, targetName: target.name, by: membership.participant.name });
      recordAudit({ type: 'moderation.kick', actor: membership.participant.name, detail: target.name, roomCode: room.code, ipHash });
      if (targetSocket) { targetSocket.emit('admin:removed', { reason: 'kicked', by: membership.participant.name }); targetSocket.disconnect(true); }
      safeAck(ack, { ok: true });
    });

    socket.on('admin:disconnect', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const target = requireHost(String(payload.targetId || ''), ack);
      if (!target) return;
      const { room } = membership;
      const targetSocket = io.sockets.sockets.get(target.id);
      io.to(channelFor(room.code)).emit('admin:action', { type: 'disconnect', targetId: target.id, targetName: target.name, by: membership.participant.name });
      if (targetSocket) { targetSocket.emit('admin:removed', { reason: 'disconnected', by: membership.participant.name }); targetSocket.disconnect(true); }
      safeAck(ack, { ok: true });
    });

    socket.on('admin:ban', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const target = requireHost(String(payload.targetId || ''), ack);
      if (!target) return;
      const { room } = membership;
      const minutes = Math.min(10080, Math.max(1, Number(payload.minutes) || BAN_DEFAULT_MINUTES));
      const ban = {
        deviceHash: target.deviceHash,
        ipHash: target.ipHash,
        name: target.name,
        until: Date.now() + minutes * 60_000,
        reason: String(payload.reason || '').slice(0, 120)
      };
      await rooms.addBan(room, ban);
      const targetSocket = io.sockets.sockets.get(target.id);
      io.to(channelFor(room.code)).emit('admin:action', { type: 'ban', targetId: target.id, targetName: target.name, by: membership.participant.name, minutes });
      recordAudit({ type: 'moderation.ban', actor: membership.participant.name, detail: `${target.name} for ${minutes}m${ban.reason ? `: ${ban.reason}` : ''}`, roomCode: room.code, ipHash });
      if (targetSocket) { targetSocket.emit('admin:removed', { reason: 'banned', by: membership.participant.name, minutes }); targetSocket.disconnect(true); }
      safeAck(ack, { ok: true, ban });
    });

    socket.on('admin:unban', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const removed = await rooms.removeBan(membership.room, {
        deviceHash: String(payload.deviceHash || ''),
        ipHash: String(payload.ipHash || '')
      });
      io.to(channelFor(membership.room.code)).emit('admin:action', { type: 'unban', by: membership.participant.name });
      safeAck(ack, { ok: true, removed });
    });

    socket.on('admin:transfer', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const target = requireHost(String(payload.targetId || ''), ack);
      if (!target) return;
      membership.room.hostId = target.id;
      rooms.setHost(membership.room, target.id).catch(() => {});
      io.to(channelFor(membership.room.code)).emit('admin:host', { hostId: target.id, hostName: target.name });
      safeAck(ack, { ok: true });
    });

    /* -------- Room settings (v15): host renames / manages the password -------- */
    socket.on('room:rename', async (payload = {}, ack) => {
      try {
        if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
        if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
        if (!allowRateFor(socket, 'roomSettingsRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const name = await rooms.setRoomName(membership.room, payload.name);
        // Instant for everyone: header + tab title update live.
        io.to(channelFor(membership.room.code)).emit('room:renamed', { name, by: membership.participant.name });
        safeAck(ack, { ok: true, name });
      } catch (error) {
        console.error('room:rename failed', error);
        safeAck(ack, { ok: false, error: 'rename-failed' });
      }
    });

    socket.on('room:password', async (payload = {}, ack) => {
      try {
        if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
        if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
        if (!allowRateFor(socket, 'roomSettingsRate', 5)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        if (payload.password === undefined) return safeAck(ack, { ok: false, error: 'invalid-room-password' });
        if (payload.password === '' || payload.password === null) {
          await rooms.removePassword(membership.room);
        } else {
          await rooms.setPassword(membership.room, payload.password);
        }
        // Never broadcast the password itself — only that protection changed.
        // People already inside stay inside; NEW joins follow the new rule.
        io.to(channelFor(membership.room.code)).emit('room:password-changed', {
          hasPassword: rooms.hasPassword(membership.room),
          by: membership.participant.name
        });
        safeAck(ack, { ok: true, hasPassword: rooms.hasPassword(membership.room) });
      } catch (error) {
        if (error?.message === 'invalid-room-password') {
          return safeAck(ack, { ok: false, error: 'invalid-room-password' });
        }
        console.error('room:password failed', error);
        safeAck(ack, { ok: false, error: 'password-failed' });
      }
    });

    socket.on('admin:mute', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const target = requireHost(String(payload.targetId || ''), ack);
      if (!target) return;
      const targetSocket = io.sockets.sockets.get(target.id);
      if (targetSocket) targetSocket.data.mutedUntil = Date.now() + 60_000;
      io.to(channelFor(membership.room.code)).emit('admin:action', { type: 'mute', targetId: target.id, targetName: target.name, by: membership.participant.name });
      if (targetSocket) targetSocket.emit('admin:muted', { by: membership.participant.name });
      safeAck(ack, { ok: true });
    });

    socket.on('chat:delete-any', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
      if (!allowRateFor(socket, 'deleteRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const messageId = String(payload?.messageId ?? '');
      if (!messageId) return safeAck(ack, { ok: false, error: 'message-not-found' });
      const removed = await rooms.deleteMessageAsAdmin(membership.room, messageId);
      if (!removed) return safeAck(ack, { ok: false, error: 'message-not-found' });
      io.to(channelFor(membership.room.code)).emit('chat:deleted', { messageId });
      recordAudit({ type: 'moderation.message-delete', actor: membership.participant.name, detail: messageId, roomCode: membership.room.code, ipHash });
      safeAck(ack, { ok: true });
    });

    socket.on('chat:send', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      // Mute penalty box
      if (socket.data.mutedUntil && Date.now() < socket.data.mutedUntil) {
        return safeAck(ack, { ok: false, error: 'muted', until: socket.data.mutedUntil });
      }
      if (!allowRate(socket)) return safeAck(ack, { ok: false, error: 'rate-limited' });

      const { room, participant } = membership;
      const e2ee = cleanE2eeEnvelope(payload.e2ee);
      const text = e2ee ? '' : cleanMessageText(stripInvisible(payload.text));
      if (room.e2ee?.enabled && (!e2ee || e2ee.kid !== room.e2ee.kid || String(payload.text || ''))) {
        return safeAck(ack, { ok: false, error: 'encryption-required' });
      }
      if (e2ee && (!room.e2ee?.enabled || e2ee.kid !== room.e2ee.kid)) {
        return safeAck(ack, { ok: false, error: 'encryption-key-mismatch' });
      }
      const attachment = cleanAttachment(payload.attachment, room.code);
      if (!text && !attachment && !e2ee) return safeAck(ack, { ok: false, error: 'empty-message' });
      if (text.length > MAX_MESSAGE_LENGTH) {
        return safeAck(ack, { ok: false, error: 'message-too-long' });
      }
      // Slash commands: one shared engine for rooms and servers. New clients
      // route commands through `room:command` (works with E2EE); this block
      // keeps older/plaintext clients working.
      if (text.startsWith('/')) {
        return executeRoomCommand({ text, lang: payload.lang, replyToId: payload.replyToId }, ack);
      }

      const replyResolution = roomReplyResolution(payload.replyToId);
      if (replyResolution.missing) return safeAck(ack, { ok: false, error: 'message-not-found' });

      // Burst + interval anti-spam
      const now = Date.now();
      const history = socket.data.chatHistory ?? [];
      const recent = history.filter((t) => now - t < 10_000);
      if (recent.length >= MAX_MESSAGES_PER_10S) {
        socket.data.spamStrikes = (socket.data.spamStrikes || 0) + 1;
        if (socket.data.spamStrikes >= 2) socket.data.mutedUntil = now + SPAM_MUTE_MS;
        return safeAck(ack, { ok: false, error: 'spam' });
      }
      if (now - (socket.data.lastChatAt || 0) < MIN_MESSAGE_INTERVAL_MS) {
        return safeAck(ack, { ok: false, error: 'spam' });
      }

      // Content spam scoring
      if (text) {
        const scored = spamScore(text, (socket.data.textHistory || []).slice(-5));
        if (!scored.ok) {
          socket.data.spamStrikes = (socket.data.spamStrikes || 0) + 1;
          if (socket.data.spamStrikes >= 2) socket.data.mutedUntil = now + SPAM_MUTE_MS;
          return safeAck(ack, { ok: false, error: 'spam' });
        }
      }

      socket.data.lastChatAt = now;
      socket.data.chatHistory = [...recent, now];
      if (text) {
        socket.data.textHistory = [...(socket.data.textHistory || []).slice(-9), { text: text.toLowerCase().replace(/\s+/g, ' '), at: now }];
      }

      const message = {
        id: randomUUID(),
        type: 'text',
        text,
        ...(e2ee ? { e2ee } : {}),
        attachment,
        authorId: participant.id,
        authorName: participant.name,
        authorPictureUrl: participant.pictureUrl || '',
        // Device icon next to the name in chat (kept in history so icons
        // still render for authors who already left).
        authorDeviceType: participant.deviceType || '',
        // Snapshot of what the author was playing when the message was sent,
        // so history keeps the "Playing X" chip after they leave.
        ...(publicActivity(participant.activity) ? { authorActivity: publicActivity(participant.activity) } : {}),
        createdAt: Date.now(),
        reactions: {},
        replyTo: replyResolution.replyTo || null
      };

      try {
        await rooms.addMessage(room, message);
        io.to(channelFor(room.code)).emit('chat:message', message);
        // Hush Guard disclosure for uploaded files
        if (message.attachment) {
          const guardMsg = {
            id: randomUUID(),
            type: 'text',
            text: `🛡️ Hush Guard disclosed upload: "${message.attachment.name}" (${message.attachment.mime || 'file'}, ${Math.round((message.attachment.size || 0) / 1024)} KB) by ${message.authorName}.`,
            authorId: 'hush-guard',
            authorName: 'Hush Guard',
            authorPictureUrl: '',
            authorDeviceType: '',
            createdAt: Date.now(),
            reactions: {},
            isGuard: true
          };
          await rooms.addMessage(room, guardMsg);
          io.to(channelFor(room.code)).emit('chat:message', guardMsg);
          recordAudit({
            type: 'upload.disclosed',
            actor: message.authorName,
            detail: `${message.attachment.name} (${message.attachment.mime || 'file'}, ${Math.round((message.attachment.size || 0) / 1024)} KB)`,
            roomCode: room.code,
            ipHash
          });
        }
        safeAck(ack, { ok: true, id: message.id, createdAt: message.createdAt });
      } catch (error) {
        console.error('chat:send failed', error);
        safeAck(ack, { ok: false, error: 'send-failed' });
      }
    });

    // Command transport for encrypted rooms: the composer text stays local,
    // only the command line reaches the server, so /help works even when the
    // chat itself is end-to-end encrypted.
    socket.on('room:command', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (socket.data.mutedUntil && Date.now() < socket.data.mutedUntil) {
        return safeAck(ack, { ok: false, error: 'muted', until: socket.data.mutedUntil });
      }
      if (!allowRateFor(socket, 'commandRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      return executeRoomCommand(payload, ack);
    });

    socket.on('chat:edit', async (payload = {}, ack) => {
      try {
        if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
        if (!allowRateFor(socket, 'editRate', RATE_MAX)) {
          return safeAck(ack, { ok: false, error: 'rate-limited' });
        }
        const messageId = String(payload?.messageId ?? '');
        const e2ee = cleanE2eeEnvelope(payload.e2ee);
        const text = e2ee ? '' : cleanMessageText(stripInvisible(payload?.text));
        if (membership.room.e2ee?.enabled && (!e2ee || e2ee.kid !== membership.room.e2ee.kid || String(payload.text || ''))) {
          return safeAck(ack, { ok: false, error: 'encryption-required' });
        }
        if (!messageId || (!text && !e2ee)) return safeAck(ack, { ok: false, error: 'empty-message' });
        if (text.length > MAX_MESSAGE_LENGTH) {
          return safeAck(ack, { ok: false, error: 'message-too-long' });
        }
        const updated = await rooms.editMessage(
          membership.room,
          messageId,
          socket.id,
          text,
          e2ee
        );
        if (!updated) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(channelFor(membership.room.code)).emit('chat:edited', {
          messageId,
          text: updated.text,
          ...(updated.e2ee ? { e2ee: updated.e2ee } : {}),
          editedAt: updated.editedAt
        });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('chat:edit failed', error);
        safeAck(ack, { ok: false, error: 'edit-failed' });
      }
    });

    socket.on('chat:delete', async (payload = {}, ack) => {
      try {
        if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
        if (!allowRateFor(socket, 'deleteRate', RATE_MAX)) {
          return safeAck(ack, { ok: false, error: 'rate-limited' });
        }
        const messageId = String(payload?.messageId ?? '');
        if (!messageId) return safeAck(ack, { ok: false, error: 'message-not-found' });
        const removed = await rooms.deleteMessage(membership.room, messageId, socket.id);
        if (!removed) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(channelFor(membership.room.code)).emit('chat:deleted', { messageId });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('chat:delete failed', error);
        safeAck(ack, { ok: false, error: 'delete-failed' });
      }
    });

    socket.on('chat:pin', async (payload = {}, ack) => {
      try {
        if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
        // v15.23 review: pinning is a host-only moderation action (the old
        // handler let any member pin/unpin).
        if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
        if (!allowRateFor(socket, 'pinRate', RATE_MAX)) {
          return safeAck(ack, { ok: false, error: 'rate-limited' });
        }
        const messageId = String(payload?.messageId ?? '');
        if (!messageId) {
          await rooms.unpinMessage(membership.room);
          io.to(channelFor(membership.room.code)).emit('chat:pinned', { pinnedMessageId: null });
          return safeAck(ack, { ok: true });
        }
        const pinned = await rooms.pinMessage(membership.room, messageId);
        if (!pinned) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(channelFor(membership.room.code)).emit('chat:pinned', { pinnedMessageId: messageId });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('chat:pin failed', error);
        safeAck(ack, { ok: false, error: 'pin-failed' });
      }
    });

    socket.on('chat:typing', (payload = {}) => {
      if (!membership) return;
      if (!allowRateFor(socket, 'typingRate', TYPING_RATE_MAX)) return;
      socket.to(channelFor(membership.room.code)).emit('chat:typing', {
        id: socket.id,
        name: membership.participant.name,
        typing: asBoolean(payload.typing)
      });
    });

    socket.on('chat:react', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!allowRateFor(socket, 'reactRate', REACTION_RATE_MAX)) {
        return safeAck(ack, { ok: false, error: 'rate-limited' });
      }
      const emoji = String(payload.emoji ?? '');
      const messageId = String(payload.messageId ?? '');
      if (!isAllowedReaction(emoji) || !messageId) {
        return safeAck(ack, { ok: false, error: 'invalid-reaction' });
      }

      try {
        const reactions = await rooms.toggleReaction(
          membership.room,
          messageId,
          emoji,
          socket.id
        );
        if (!reactions) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(channelFor(membership.room.code)).emit('chat:reaction', {
          messageId,
          reactions
        });
        safeAck(ack, { ok: true, reactions });
      } catch (error) {
        console.error('chat:react failed', error);
        safeAck(ack, { ok: false, error: 'reaction-failed' });
      }
    });

    socket.on('soundboard:play', (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!allowRateFor(socket, 'boardRate', SOUNDBOARD_MAX_PER_5S)) {
        return safeAck(ack, { ok: false, error: 'rate-limited' });
      }
      const id = String(payload?.id ?? '');
      // Built-in synth sound?
      if (SOUNDBOARD_SET.has(id)) {
        io.to(channelFor(membership.room.code)).emit('soundboard:play', {
          id, custom: false,
          from: socket.id,
          name: membership.participant.name
        });
        return safeAck(ack, { ok: true });
      }
      // Or this room's custom sound (uuid in room.customSounds)?
      const custom = (membership.room.customSounds || []).find((s) => s.id === id);
      if (!custom) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      io.to(channelFor(membership.room.code)).emit('soundboard:play', {
        id: custom.id, custom: true, url: custom.url, imageUrl: custom.imageUrl || '', emojiId: custom.emojiId, soundName: custom.name,
        from: socket.id,
        name: membership.participant.name
      });
      safeAck(ack, { ok: true });
    });

    socket.on('soundboard:deleteCustom', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!allowRateFor(socket, 'boardRate', SOUNDBOARD_MAX_PER_5S)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const id = String(payload?.id ?? '');
      const room = membership.room;
      const target = (room.customSounds || []).find((s) => s.id === id);
      if (!target) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      // Only the person who added it, or the host, may delete it.
      if (target.addedById !== socket.id && !isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
      const removed = await rooms.removeCustomSound(room, id);
      if (!removed) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      io.to(channelFor(room.code)).emit('soundboard:deleted', { id });
      safeAck(ack, { ok: true });
    });

    socket.on('soundboard:clearCustom', async (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!isHost()) return safeAck(ack, { ok: false, error: 'not-admin' });
      if (!allowRateFor(socket, 'boardRate', SOUNDBOARD_MAX_PER_5S)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      await rooms.clearCustomSounds(membership.room);
      io.to(channelFor(membership.room.code)).emit('soundboard:cleared', {});
      safeAck(ack, { ok: true });
    });

    socket.on('reaction:send', (payload = {}) => {
      if (!membership) return;
      if (!allowRateFor(socket, 'floatRate', REACTION_RATE_MAX)) return;
      const raw = String(payload.emoji ?? '');
      if (!isAllowedFloatingReaction(raw)) return;
      io.to(channelFor(membership.room.code)).emit('reaction:receive', {
        id: socket.id,
        name: membership.participant.name,
        emoji: normalizeFloatingReaction(raw)
      });
    });

    socket.on('presence:update', (payload = {}) => {
      if (!membership) return;
      if (!allowRateFor(socket, 'presenceRate', PRESENCE_RATE_MAX)) return;
      const participant = membership.participant;
      // v15.12 smart media budgets: spectators never publish, and the
      // number of simultaneous cameras/screens shrinks as rooms crowd.
      const wantsPublish = asBoolean(payload.micOn) || asBoolean(payload.cameraOn) || asBoolean(payload.screenOn);
      if (participant.role === 'spectator' && wantsPublish) {
        socket.emit('room:error', { error: 'spectator-cannot-publish' });
        return;
      }
      const others = [...membership.room.participants.values()].filter((p) => p.id !== participant.id);
      const policy = mediaPolicy(membership.room.participants.size);
      const screens = others.filter((p) => p.screenOn).length;
      const cameras = others.filter((p) => p.cameraOn).length;
      participant.micOn = asBoolean(payload.micOn);
      participant.cameraOn = asBoolean(payload.cameraOn) && cameras < policy.maxVideoPublishers;
      participant.screenOn = asBoolean(payload.screenOn) && screens < policy.maxScreenPublishers;
      if ((asBoolean(payload.screenOn) && !participant.screenOn) || (asBoolean(payload.cameraOn) && !participant.cameraOn)) {
        try { metrics?.record?.('room.media_rejected', { code: 'media-budget', size: membership.room.participants.size }); } catch { /* ignore */ }
        socket.emit('room:error', { error: 'media-limit', policy: publicRoomPolicy(membership.room.participants.size, { publisherLimit: maxParticipants }) });
      }
      participant.handRaised = asBoolean(payload.handRaised);
      participant.deafened = asBoolean(payload.deafened);
      rooms.touch(membership.room);
      io.to(channelFor(membership.room.code)).emit('peer:updated', publicParticipant(participant));
    });

    /* -------- "Playing now" activity (desktop app only reporter) --------
     * One event serves both systems: it updates whichever memberships this
     * socket currently holds (rooms and/or a server) and fans out through
     * the channels each UI already listens to — peer:updated in rooms,
     * server:activity:updated + voice occupancy in servers. Clearing is
     * activity:null (game closed, hidden mode, or detection stopped). */
    socket.on('activity:update', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'activityRate', ACTIVITY_RATE_MAX)) {
        return safeAck(ack, { ok: false, error: 'rate-limited' });
      }
      if (!membership && !serverMembership) {
        return safeAck(ack, { ok: false, error: 'not-in-room' });
      }
      const activity = payload.activity === null || payload.activity === undefined
        ? null
        : cleanActivity(payload.activity);
      // A non-null payload that fails cleaning is ignored, not broadcast as a
      // bogus clear: only an explicit null (or a valid activity) takes effect.
      if (payload.activity != null && !activity) {
        return safeAck(ack, { ok: false, error: 'invalid-activity' });
      }

      if (membership) {
        membership.participant.activity = activity;
        rooms.touch(membership.room);
        io.to(channelFor(membership.room.code)).emit('peer:updated', publicParticipant(membership.participant));
      }

      // v15.24 review: fresh membership before fan-out — a kicked/banned
      // member's stale closure must not keep broadcasting activity. The
      // server branch is best-effort presence, so a stale membership just
      // skips it silently (the room branch above may still have applied).
      const freshServer = serverMembership ? servers?.get(serverMembership.server.id) : null;
      const serverFresh = Boolean(serverMembership && freshServer
        && servers.isMember(freshServer, serverMembership.deviceId)
        && !servers.isBanned(freshServer, serverMembership.deviceId));
      if (serverFresh) {
        serverMembership.server = freshServer;
        const { server, participant } = serverMembership;
        participant.activity = activity;
        // Keep every presence copy in sync: the server-wide online list and
        // the voice/temp occupancy entries are separate records.
        const onlineEntry = serverOnline.get(server.id)?.get(socket.id);
        if (onlineEntry) onlineEntry.activity = activity;
        const voiceEntry = serverMembership.voiceChannelId
          ? voiceOccupancy.get(server.id)?.get(serverMembership.voiceChannelId)?.get(socket.id)
          : null;
        if (voiceEntry) voiceEntry.activity = activity;
        const tempEntry = serverMembership.tempRoomId
          ? tempOccupancy.get(server.id)?.get(serverMembership.tempRoomId)?.get(socket.id)
          : null;
        if (tempEntry) tempEntry.activity = activity;
        io.to(serverChannelFor(server.id)).emit('server:activity:updated', {
          id: socket.id,
          memberId: servers ? servers.memberIdFor(serverMembership.deviceId) : null,
          activity
        });
        emitVoiceOccupancy(server.id);
      }

      safeAck(ack, { ok: true, activity });
    });

    /* -------- Servers: independent from rooms (own chat + voice) -------- */
    function cleanServerAttachment(raw, serverId, channelId) {
      if (!raw || typeof raw !== 'object') return null;
      const url = String(raw.url ?? '');
      const prefix = `/uploads/server-${serverId}/${channelId}/`;
      if (!url.startsWith(prefix) || hasPathTraversal(url)) return null;
      const name = String(raw.name ?? 'File').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || 'File';
      const size = Number(raw.size);
      const e2ee = cleanAttachmentCrypto(raw.e2ee);
      // Encrypted attachments hide their real type, so they use the largest
      // budget (the client enforced the per-type limit before encryption).
      const limit = e2ee ? MAX_VIDEO_UPLOAD_BYTES + 1024 : maxUploadBytesForAttachment({ mime: raw.mime, name });
      if (!Number.isFinite(size) || size < 0 || size > limit) return null;
      return {
        url,
        name,
        size,
        mime: String(raw.mime ?? 'application/octet-stream').slice(0, 100),
        ...(e2ee ? { e2ee } : {})
      };
    }

    socket.on('server:join', async (payload = {}, ack) => {
      if (!servers) return safeAck(ack, { ok: false, error: 'server-unavailable' });
      if (!allowRateFor(socket, 'serverJoinRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const serverId = String(payload.serverId || '');
      const server = servers.get(serverId);
      if (!server) return safeAck(ack, { ok: false, error: 'server-not-found' });
      const deviceId = cleanDeviceId(payload.deviceId) || '';
      const banned = deviceId ? servers.isBanned(server, deviceId) : null;
      if (banned) return safeAck(ack, { ok: false, error: 'banned', until: banned.until ?? null });
      const joined = await servers.join(serverId, {
        deviceId: payload.deviceId, name: payload.name, pictureUrl: payload.pictureUrl, inviteCode: payload.inviteCode
      });
      if (!joined) {
        const exists = servers.get(serverId);
        if (!exists) return safeAck(ack, { ok: false, error: 'server-not-found' });
        if (servers.isBanned(exists, deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
        return safeAck(ack, { ok: false, error: 'invite-required' });
      }
      // Validated: only now leave the previous server membership, so a
      // failed join never drops you out of the server you were in.
      leaveServer();
      // One socket per device per server: close the old tab's socket so
      // presence and voice do not flood with clones.
      if (deviceId) {
        for (const p of serverOnlineRaw(serverId)) {
          if (p.deviceId === deviceId && p.id !== socket.id) {
            const oldSocket = io.sockets.sockets.get(p.id);
            if (oldSocket) {
              oldSocket.emit('room:error', { error: 'duplicate-device' });
              oldSocket.disconnect(true);
            }
            untrackServerOnline(serverId, p.id);
          }
        }
      }
      // Load history BEFORE joining the channel, so a history failure
      // never leaves a ghost membership behind.
      const requested = String(payload.channelId || '');
      const requestedChannel = requested ? server.channels.find((c) => c.id === requested) : null;
      const firstText = requestedChannel && requestedChannel.type === 'text'
        ? requestedChannel
        : server.channels.find((c) => c.type === 'text') || server.channels[0];
      let messages = [];
      try {
        messages = firstText ? await servers.loadMessages(serverId, firstText.id) : [];
      } catch (error) {
        console.error('server:join loadMessages failed', error);
        return safeAck(ack, { ok: false, error: 'history-failed' });
      }
      const participant = {
        id: socket.id,
        name: cleanName(stripInvisible(payload.name)),
        pictureUrl: cleanProfilePicture(payload.pictureUrl, deviceId),
        micOn: false,
        cameraOn: false,
        screenOn: false,
        // "Playing now" reported by the desktop app on join (null on web).
        activity: cleanActivity(payload.activity),
        joinedAt: Date.now()
      };
      serverMembership = { server, participant, deviceId: deviceId || socket.id, voiceChannelId: null, tempRoomId: null };
      socket.data.serverId = serverId;
      socket.data.serverDeviceId = deviceId || '';
      socket.data.serverVoiceChannelId = null;
      socket.data.serverTempRoomId = null;
      trackServerOnline(serverId, socket.id, { id: socket.id, name: participant.name, pictureUrl: participant.pictureUrl, deviceId: deviceId || '', memberId: servers.memberIdFor(deviceId || ''), activity: participant.activity });
      socket.join(serverChannelFor(serverId));
      socket.to(serverChannelFor(serverId)).emit('server:peer:joined', { participant: { id: participant.id, name: participant.name, pictureUrl: participant.pictureUrl, memberId: servers.memberIdFor(deviceId || ''), activity: publicActivity(participant.activity), badges: ownerBadgesFor({ name: participant.name, deviceId: deviceId || '' }) } });
      // A1: issue a session token bound to this device+server for REST calls.
      const sessionToken = sessions && deviceId ? sessions.issue(deviceId, serverId) : '';
      const guardOnline = { id: 'hush-guard', name: 'Hush Guard', pictureUrl: '', memberId: 'guard', isGuard: true, roleLabel: 'Protection' };
      const serverSummary = servers.publicSummary(server, deviceId || null);
      // Inject virtual guard member into summary for display
      if (serverSummary && Array.isArray(serverSummary.members)) {
        serverSummary.members = [...serverSummary.members, { memberId: 'guard', name: 'Hush Guard', pictureUrl: '', joinedAt: 0, isOwner: false, isYou: false, roleIds: ['guard'], isGuard: true, roleLabel: 'Protection' }];
      }
      safeAck(ack, {
        ok: true,
        self: { id: socket.id, name: participant.name, deviceId: deviceId || '', memberId: servers.memberIdFor(deviceId || ''), badges: ownerBadgesFor({ name: participant.name, deviceId: deviceId || '' }) },
        server: serverSummary,
        membersOnline: [...serverOnlineList(serverId, deviceId), guardOnline],
        tempRooms: listTempRooms(serverId),
        voiceOccupancy: voiceOccupancySnapshot(serverId),
        tempOccupancy: tempOccupancySnapshot(serverId),
        messages: messages.map((message) => servers.publicMessage(message, deviceId)),
        channelId: firstText?.id ?? null,
        playState: publicPlayState(firstText ? serverPlayStates.get(`${serverId}:${firstText.id}`) : null),
        playStates: [...serverPlayStates.entries()]
          .filter(([key]) => key.startsWith(`${serverId}:`))
          .map(([, state]) => publicPlayState(state)),
        sessionToken
      });
    });

    socket.on('server:history', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'historyRate', 20)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        if (servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
        const channelId = String(payload.channelId || '');
        if (!isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const channel = fresh.channels.find((c) => c.id === channelId);
        if (!channel || channel.type !== 'text') return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const messages = await servers.loadMessages(fresh.id, channelId);
        safeAck(ack, {
          ok: true,
          messages: messages.map((message) => servers.publicMessage(message, serverMembership.deviceId)),
          playState: publicPlayState(serverPlayStates.get(`${fresh.id}:${channelId}`))
        });
      } catch (error) {
        console.error('server:history failed', error);
        safeAck(ack, { ok: false, error: 'history-failed' });
      }
    });

    /* E2EE key exchange relay: browsers use these to discover a key holder
       and to trade WebRTC offers/answers/ICE over the existing socket. The
       server only forwards opaque signalling; the AES key itself travels
       exclusively over the peer-to-peer Data Channel. */
    function validE2eePeer() {
      if (!servers || !serverMembership) return null;
      const fresh = servers.get(serverMembership.server.id);
      if (!fresh) return null;
      serverMembership.server = fresh;
      if (!servers.isMember(fresh, serverMembership.deviceId)) return null;
      if (servers.isBanned(fresh, serverMembership.deviceId)) return null;
      return fresh;
    }

    socket.on('server:e2ee:need', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'e2eeNeedRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = validE2eePeer();
      if (!fresh) return safeAck(ack, { ok: false, error: 'not-in-server' });
      // Ask any online member who holds the group key to offer it.
      socket.to(serverChannelFor(fresh.id)).emit('server:e2ee:need', {
        from: socket.id,
        kid: String(payload.kid ?? '').slice(0, 64)
      });
      safeAck(ack, { ok: true });
    });

    socket.on('server:e2ee:hello', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'e2eeSignalRate', E2EE_SIGNAL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = validE2eePeer();
      if (!fresh) return safeAck(ack, { ok: false, error: 'not-in-server' });
      const to = String(payload.to ?? '');
      const target = to ? io.sockets.sockets.get(to) : null;
      if (!target || target.id === socket.id || target.data.serverId !== fresh.id) {
        return safeAck(ack, { ok: false, error: 'peer-not-found' });
      }
      target.emit('server:e2ee:hello', {
        from: socket.id,
        kid: String(payload.kid ?? '').slice(0, 64)
      });
      safeAck(ack, { ok: true });
    });

    socket.on('server:e2ee:signal', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'e2eeSignalRate', E2EE_SIGNAL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = validE2eePeer();
      if (!fresh) return safeAck(ack, { ok: false, error: 'not-in-server' });
      const to = String(payload.to ?? '');
      const target = to ? io.sockets.sockets.get(to) : null;
      if (!target || target.id === socket.id || target.data.serverId !== fresh.id) {
        return safeAck(ack, { ok: false, error: 'peer-not-found' });
      }
      const kind = String(payload.kind ?? '');
      if (kind !== 'offer' && kind !== 'answer' && kind !== 'ice') {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      const data = payload.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      // SDP is a few KB; candidates are tiny. Never relay unbounded blobs.
      const maxBytes = kind === 'ice' ? E2EE_ICE_MAX_BYTES : E2EE_SDP_MAX_BYTES;
      let encoded;
      try { encoded = JSON.stringify(data); } catch { encoded = null; }
      if (!encoded || Buffer.byteLength(encoded) > maxBytes) {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      target.emit('server:e2ee:signal', { from: socket.id, kind, data });
      safeAck(ack, { ok: true });
    });

    // Room E2EE key hand-off (v15.19, /requestkey): a member who joined
    // without the room key asks; the relay forwards the request ONLY to the
    // current host, whose client prompts for explicit approval before the
    // key travels over a WebRTC Data Channel (never through this server).
    function validRoomPeer() {
      if (!membership?.room) return null;
      if (!membership.room.participants?.has(socket.id)) return null;
      return membership.room;
    }

    socket.on('room:e2ee:need', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'roomE2eeNeedRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const room = validRoomPeer();
      if (!room) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!room.e2ee?.enabled) return safeAck(ack, { ok: false, error: 'encryption-not-enabled' });
      const hostId = room.hostId;
      const host = hostId ? io.sockets.sockets.get(hostId) : null;
      if (!host) return safeAck(ack, { ok: false, error: 'host-unavailable' });
      if (host.id === socket.id) return safeAck(ack, { ok: false, error: 'you-are-host' });
      const self = room.participants.get(socket.id);
      host.emit('room:e2ee:need', {
        from: socket.id,
        fromName: String(self?.name || '').slice(0, MAX_NAME_LENGTH),
        kid: String(payload.kid ?? '').slice(0, 64)
      });
      safeAck(ack, { ok: true });
    });

    socket.on('room:e2ee:hello', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'e2eeSignalRate', E2EE_SIGNAL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const room = validRoomPeer();
      if (!room) return safeAck(ack, { ok: false, error: 'not-in-room' });
      const to = String(payload.to ?? '');
      const target = to ? io.sockets.sockets.get(to) : null;
      if (!target || target.id === socket.id || target.data.roomCode !== room.code) {
        return safeAck(ack, { ok: false, error: 'peer-not-found' });
      }
      target.emit('room:e2ee:hello', {
        from: socket.id,
        kid: String(payload.kid ?? '').slice(0, 64)
      });
      safeAck(ack, { ok: true });
    });

    socket.on('room:e2ee:signal', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'e2eeSignalRate', E2EE_SIGNAL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const room = validRoomPeer();
      if (!room) return safeAck(ack, { ok: false, error: 'not-in-room' });
      const to = String(payload.to ?? '');
      const target = to ? io.sockets.sockets.get(to) : null;
      if (!target || target.id === socket.id || target.data.roomCode !== room.code) {
        return safeAck(ack, { ok: false, error: 'peer-not-found' });
      }
      const kind = String(payload.kind ?? '');
      if (kind !== 'offer' && kind !== 'answer' && kind !== 'ice') {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      const data = payload.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      const maxBytes = kind === 'ice' ? E2EE_ICE_MAX_BYTES : E2EE_SDP_MAX_BYTES;
      let encoded;
      try { encoded = JSON.stringify(data); } catch { encoded = null; }
      if (!encoded || Buffer.byteLength(encoded) > maxBytes) {
        return safeAck(ack, { ok: false, error: 'invalid-signal' });
      }
      target.emit('room:e2ee:signal', { from: socket.id, kind, data });
      safeAck(ack, { ok: true });
    });

    socket.on('server:chat:send', async (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (socket.data.mutedUntil && Date.now() < socket.data.mutedUntil) return safeAck(ack, { ok: false, error: 'muted' });
      if (!allowRate(socket)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const { server, participant, deviceId } = serverMembership;
      // The server object may be stale after a REST rename/kick: refresh.
      const freshServer = servers.get(server.id);
      if (!freshServer) return safeAck(ack, { ok: false, error: 'server-not-found' });
      serverMembership.server = freshServer;
      if (!servers.isMember(freshServer, deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
      if (servers.isBanned(freshServer, deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
      const channelId = String(payload.channelId || '');
      const channel = freshServer.channels.find((c) => c.id === channelId && c.type === 'text');
      if (!channel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
      // E2EE messages carry an opaque envelope instead of text. The server
      // never has the key and cannot inspect the plaintext.
      const e2ee = cleanE2eeEnvelope(payload.e2ee);
      const text = e2ee ? '' : cleanMessageText(stripInvisible(payload.text));
      // Server slash commands: same shared engine as rooms. New clients use
      // `server:command`; this keeps plaintext/older clients working.
      if (!e2ee && text.startsWith('/')) {
        return executeServerCommand({ text, lang: payload.lang, replyToId: payload.replyToId }, ack, freshServer, channelId);
      }
      const attachment = cleanServerAttachment(payload.attachment, server.id, channelId);
      if (freshServer.e2ee?.enabled) {
        if ((text && !e2ee) || (attachment && !attachment.e2ee) || (!e2ee && !attachment?.e2ee)) {
          return safeAck(ack, { ok: false, error: 'encryption-required' });
        }
      }
      let replyTo = null;
      if (payload.replyToId) {
        let source;
        try {
          source = await servers.findMessage(server.id, channelId, String(payload.replyToId));
        } catch (error) {
          console.error('server:chat:reply lookup failed', error);
          return safeAck(ack, { ok: false, error: 'send-failed' });
        }
        if (!source) return safeAck(ack, { ok: false, error: 'message-not-found' });
        replyTo = replyQuoteFrom(source);
      }
      if (!text && !e2ee && !attachment) return safeAck(ack, { ok: false, error: 'empty-message' });
      if (text.length > MAX_MESSAGE_LENGTH) return safeAck(ack, { ok: false, error: 'message-too-long' });
      const now = Date.now();
      const recent = (socket.data.chatHistory ?? []).filter((t) => now - t < 10_000);
      if (recent.length >= MAX_MESSAGES_PER_10S) {
        socket.data.spamStrikes = (socket.data.spamStrikes || 0) + 1;
        if (socket.data.spamStrikes >= 2) socket.data.mutedUntil = now + SPAM_MUTE_MS;
        return safeAck(ack, { ok: false, error: 'spam' });
      }
      if (now - (socket.data.lastChatAt || 0) < MIN_MESSAGE_INTERVAL_MS) {
        return safeAck(ack, { ok: false, error: 'spam' });
      }
      if (text) {
        const scored = spamScore(text, (socket.data.textHistory || []).slice(-5));
        if (!scored.ok) {
          socket.data.spamStrikes = (socket.data.spamStrikes || 0) + 1;
          if (socket.data.spamStrikes >= 2) socket.data.mutedUntil = now + SPAM_MUTE_MS;
          return safeAck(ack, { ok: false, error: 'spam' });
        }
      }
      socket.data.lastChatAt = now;
      socket.data.chatHistory = [...recent, now];
      if (text) {
        socket.data.textHistory = [...(socket.data.textHistory || []).slice(-9), { text: text.toLowerCase().replace(/\s+/g, ' '), at: now }];
      }
      const message = {
        id: randomUUID(), type: 'text', text,
        ...(e2ee ? { e2ee } : {}),
        attachment,
        authorId: participant.id, authorDeviceId: deviceId, authorName: participant.name,
        authorPictureUrl: participant.pictureUrl || '',
        // Snapshot of what the author was playing when the message was sent
        // (kept in history like the device icon in rooms).
        ...(publicActivity(participant.activity) ? { authorActivity: publicActivity(participant.activity) } : {}),
        createdAt: Date.now(), reactions: {}, channelId, replyTo
      };
      try {
        await servers.addMessage(server.id, channelId, message);
        const room = serverChannelFor(server.id);
        io.to(room).except(socket.id).emit('server:chat:message', servers.publicMessage(message, ''));
        socket.emit('server:chat:message', servers.publicMessage(message, deviceId));
        // Hush Guard disclosure for uploaded files
        if (message.attachment) {
          const guardMsg = {
            id: randomUUID(),
            type: 'text',
            text: `🛡️ Hush Guard disclosed upload: "${message.attachment.name}" (${message.attachment.mime || 'file'}, ${Math.round((message.attachment.size || 0) / 1024)} KB) by ${message.authorName}.`,
            attachment: null,
            authorId: 'hush-guard',
            authorDeviceId: 'hush-guard',
            authorName: 'Hush Guard',
            authorPictureUrl: '',
            createdAt: Date.now(),
            reactions: {},
            channelId,
            replyTo: null,
            isGuard: true
          };
          await servers.addMessage(server.id, channelId, guardMsg);
          io.to(room).except(socket.id).emit('server:chat:message', servers.publicMessage(guardMsg, ''));
          socket.emit('server:chat:message', servers.publicMessage(guardMsg, deviceId));
          recordAudit({
            type: 'upload.disclosed',
            actor: message.authorName,
            detail: `${message.attachment.name} (${message.attachment.mime || 'file'}, ${Math.round((message.attachment.size || 0) / 1024)} KB)`,
            serverId: server.id
          });
        }
        safeAck(ack, { ok: true, id: message.id });
      } catch (error) {
        console.error('server:chat:send failed', error);
        safeAck(ack, { ok: false, error: 'send-failed' });
      }
    });

    // Command transport for E2EE servers. The command line is plaintext by
    // design (it is an instruction, not a message); the reply is a public
    // guard/system message so encrypted chat history stays untouched.
    socket.on('server:command', async (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (socket.data.mutedUntil && Date.now() < socket.data.mutedUntil) return safeAck(ack, { ok: false, error: 'muted' });
      if (!allowRateFor(socket, 'commandRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = servers.get(serverMembership.server.id);
      if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
      serverMembership.server = fresh;
      const { deviceId, participant } = serverMembership;
      if (!servers.isMember(fresh, deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
      if (servers.isBanned(fresh, deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
      const channelId = String(payload.channelId || '');
      const channel = fresh.channels.find((c) => c.id === channelId && c.type === 'text');
      if (!channel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
      return executeServerCommand(payload, ack, fresh, channelId);
    });

    socket.on('server:chat:forward', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (socket.data.mutedUntil && Date.now() < socket.data.mutedUntil) return safeAck(ack, { ok: false, error: 'muted' });
        if (!allowRateFor(socket, 'forwardRate', 8)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        const { deviceId, participant } = serverMembership;
        if (!servers.isMember(fresh, deviceId) || servers.isBanned(fresh, deviceId)) {
          return safeAck(ack, { ok: false, error: 'not-member' });
        }
        const sourceChannelId = String(payload.sourceChannelId ?? '');
        const targetChannelId = String(payload.targetChannelId ?? '');
        const sourceChannel = fresh.channels.find((channel) => channel.id === sourceChannelId && channel.type === 'text');
        const targetChannel = fresh.channels.find((channel) => channel.id === targetChannelId && channel.type === 'text');
        if (!sourceChannel || !targetChannel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const source = await servers.findMessage(fresh.id, sourceChannelId, String(payload.messageId ?? ''));
        if (!source) return safeAck(ack, { ok: false, error: 'message-not-found' });
        const origin = source.forwardedFrom || {
          authorName: source.authorName,
          channelName: sourceChannel.name,
          text: source.text,
          attachment: source.attachment
        };
        // A forward carries the original ciphertext (never a server-side
        // plaintext copy). The browser decrypts it like any other message.
        const originE2ee = cleanE2eeEnvelope(
          source.forwardedFrom ? source.forwardedFrom.e2ee : source.e2ee
        );
        if (fresh.e2ee?.enabled) {
          if (origin.attachment && !cleanAttachmentCrypto(origin.attachment.e2ee)) {
            return safeAck(ack, { ok: false, error: 'encryption-required' });
          }
          if (!originE2ee && !origin.attachment?.e2ee) {
            return safeAck(ack, { ok: false, error: 'encryption-required' });
          }
        }
        const message = {
          id: randomUUID(), type: 'text', text: '', attachment: null,
          authorId: participant.id, authorDeviceId: deviceId, authorName: participant.name,
          createdAt: Date.now(), editedAt: undefined, reactions: {}, channelId: targetChannelId,
          forwardedFrom: {
            sourceChannelId: source.forwardedFrom?.sourceChannelId || sourceChannelId,
            authorName: String(origin.authorName || 'Guest').slice(0, 32),
            channelName: String(origin.channelName || sourceChannel.name).slice(0, 32),
            text: originE2ee ? '' : String(origin.text || '').slice(0, 1000),
            ...(originE2ee ? { e2ee: originE2ee } : {}),
            attachment: origin.attachment || null
          }
        };
        const stored = await servers.addMessage(fresh.id, targetChannelId, message);
        if (!stored) return safeAck(ack, { ok: false, error: 'send-failed' });
        const room = serverChannelFor(fresh.id);
        io.to(room).except(socket.id).emit('server:chat:message', servers.publicMessage(message, ''));
        socket.emit('server:chat:message', servers.publicMessage(message, deviceId));
        safeAck(ack, { ok: true, id: message.id });
      } catch (error) {
        console.error('server:chat:forward failed', error);
        safeAck(ack, { ok: false, error: 'send-failed' });
      }
    });

    socket.on('server:chat:edit', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'editRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const channelId = String(payload.channelId || '');
        if (!isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const messageId = String(payload.messageId || '');
        const e2ee = cleanE2eeEnvelope(payload.e2ee);
        if (fresh.e2ee?.enabled && !e2ee) return safeAck(ack, { ok: false, error: 'encryption-required' });
        const text = e2ee ? '' : cleanMessageText(stripInvisible(payload.text));
        if (!messageId || (!e2ee && !text) || !channelId) return safeAck(ack, { ok: false, error: 'empty-message' });
        if (text.length > MAX_MESSAGE_LENGTH) return safeAck(ack, { ok: false, error: 'message-too-long' });
        if (text) {
          const scored = spamScore(text);
          if (!scored.ok) return safeAck(ack, { ok: false, error: 'spam' });
        }
        const updated = await servers.editMessage(fresh.id, channelId, messageId, serverMembership.deviceId, text, e2ee);
        if (!updated) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(serverChannelFor(fresh.id)).emit('server:chat:edited', {
          channelId,
          messageId,
          text: updated.text,
          ...(updated.e2ee ? { e2ee: updated.e2ee } : {}),
          editedAt: updated.editedAt
        });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('server:chat:edit failed', error);
        safeAck(ack, { ok: false, error: 'edit-failed' });
      }
    });

    socket.on('server:chat:delete', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'deleteRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const channelId = String(payload.channelId || '');
        if (!isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const messageId = String(payload.messageId || '');
        const removed = await servers.deleteMessage(fresh.id, channelId, messageId, serverMembership.deviceId);
        if (!removed) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(serverChannelFor(fresh.id)).emit('server:chat:deleted', { channelId, messageId });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('server:chat:delete failed', error);
        safeAck(ack, { ok: false, error: 'delete-failed' });
      }
    });

    socket.on('server:chat:deleteAny', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'deleteRate', RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const { deviceId } = serverMembership;
        if (!servers.hasPermission(fresh, deviceId, 'manage_messages')) return safeAck(ack, { ok: false, error: 'not-admin' });
        const channelId = String(payload.channelId || '');
        if (!isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const messageId = String(payload.messageId || '');
        const removed = await servers.deleteMessageAsAdmin(fresh.id, channelId, messageId);
        if (!removed) return safeAck(ack, { ok: false, error: 'message-not-found' });
        io.to(serverChannelFor(fresh.id)).emit('server:chat:deleted', { channelId, messageId });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('server:chat:deleteAny failed', error);
        safeAck(ack, { ok: false, error: 'delete-failed' });
      }
    });

    socket.on('server:chat:react', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'reactRate', REACTION_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const emoji = String(payload.emoji ?? '');
        const messageId = String(payload.messageId ?? '');
        const channelId = String(payload.channelId ?? '');
        if (!isAllowedReaction(emoji) || !messageId || !isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'invalid-reaction' });
        const reactions = await servers.toggleReaction(fresh.id, channelId, messageId, emoji, serverMembership.deviceId);
        if (!reactions) return safeAck(ack, { ok: false, error: 'message-not-found' });
        const publicReactions = Object.fromEntries(
          Object.entries(reactions).map(([key, deviceIds]) => [
            key, deviceIds.map((id) => servers.memberIdFor(id)).filter(Boolean)
          ]).filter(([, memberIds]) => memberIds.length)
        );
        io.to(serverChannelFor(fresh.id)).emit('server:chat:reaction', { channelId, messageId, reactions: publicReactions });
        safeAck(ack, { ok: true, reactions: publicReactions });
      } catch (error) {
        console.error('server:chat:react failed', error);
        safeAck(ack, { ok: false, error: 'react-failed' });
      }
    });

    socket.on('server:kick', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'adminRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        const { deviceId } = serverMembership;
        if (!servers.isMember(fresh, deviceId) || servers.isBanned(fresh, deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        if (!servers.hasPermission(fresh, deviceId, 'moderate_members')) return safeAck(ack, { ok: false, error: 'not-admin' });
        // Accept either deviceId (owner UI) or memberId pseudonym (redacted view).
        let targetDeviceId = cleanDeviceId(payload.deviceId);
        if (!targetDeviceId && payload.memberId) {
          const want = String(payload.memberId);
          const m = fresh.members.find((x) => {
            const h = createHash('sha256').update(x.deviceId).digest('base64url').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12);
            return `m_${h}` === want;
          });
          if (m) targetDeviceId = m.deviceId;
        }
        const ok = await servers.kick(fresh.id, deviceId, targetDeviceId);
        if (!ok) return safeAck(ack, { ok: false, error: 'user-not-found' });
        try { sessions?.revokeAllForDevice(targetDeviceId, fresh.id); } catch { /* ignore */ }
        // Disconnect the target's socket(s) right away.
        for (const p of serverOnlineRaw(fresh.id)) {
          if (p.deviceId === targetDeviceId) {
            const targetSocket = io.sockets.sockets.get(p.id);
            if (targetSocket) { targetSocket.emit('server:kicked', { by: serverMembership.participant.name }); targetSocket.disconnect(true); }
          }
        }
        io.to(serverChannelFor(fresh.id)).emit('server:members:updated', { server: servers.broadcastSummary(fresh) });
        recordAudit({ type: 'moderation.kick', actor: serverMembership.participant.name, detail: targetDeviceId, serverId: fresh.id });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('server:kick failed', error);
        safeAck(ack, { ok: false, error: 'kick-failed' });
      }
    });

    socket.on('server:channel:rename', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'channelRate', 20)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        if (!isValidChannelId(String(payload.channelId || ''))) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const channel = await servers.renameChannel(fresh.id, String(payload.channelId || ''), payload.name, serverMembership.deviceId);
        if (!channel) return safeAck(ack, { ok: false, error: 'channel-failed' });
        io.to(serverChannelFor(fresh.id)).emit('server:channels:updated', { server: servers.broadcastSummary(fresh) });
        safeAck(ack, { ok: true, channel });
      } catch (error) {
        console.error('server:channel:rename failed', error);
        safeAck(ack, { ok: false, error: 'channel-failed' });
      }
    });

    socket.on('server:voice:leave', (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      leaveServerVoice();
      safeAck(ack, { ok: true });
    });

    /* -------- Ephemeral voice rooms ("Create Room Voice") -------- */

    function cleanTempRoomName(value, fallback) {
      const name = String(value ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 32);
      return name || fallback;
    }

    socket.on('server:tempRoom:create', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'tempRoomRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const { server, participant, deviceId } = serverMembership;
        const fresh = servers.get(server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        // Any member may create a temporary voice room.
        if (!servers.isMember(fresh, deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        if (servers.isBanned(fresh, deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
        if (!tempRooms.has(fresh.id)) tempRooms.set(fresh.id, new Map());
        const map = tempRooms.get(fresh.id);
        if (map.size >= MAX_TEMP_ROOMS) return safeAck(ack, { ok: false, error: 'room-limit' });
        // Prevent double-create ghosts: if this socket already created a room
        // and is still alone in it, reuse it instead of stacking new ones.
        for (const existing of map.values()) {
          if (existing.creatorDeviceId === deviceId && existing.members.size === 1 && existing.members.has(socket.id)) {
            return safeAck(ack, { ok: true, room: { id: existing.id, name: existing.name, creatorName: existing.creatorName, memberCount: 1 }, tempRooms: listTempRooms(fresh.id) });
          }
        }
        const fallback = `Room of ${participant.name}`;
        const name = cleanTempRoomName(payload.name, fallback);
        const id = randomUUID();
        const room = {
          id, name,
          creatorDeviceId: deviceId, creatorName: participant.name,
          createdAt: Date.now(), members: new Set([socket.id])
        };
        // M3: leave previous temp room too — otherwise creator ghosts in 2 rooms.
        leaveServerTempRoom();
        leaveServerVoice();
        map.set(id, room);
        // The creator auto-joins (leave any permanent voice channel first).
        serverMembership.tempRoomId = id;
        socket.data.serverTempRoomId = id;
        socket.data.serverVoiceChannelId = null;
        trackTemp(fresh.id, id, socket.id, { id: socket.id, name: participant.name, deviceId: serverMembership.deviceId, activity: participant.activity || null });
        socket.join(tempChannelFor(fresh.id, id));
        emitTempRooms(fresh.id);
        emitVoiceOccupancy(fresh.id);
        io.to(serverChannelFor(fresh.id)).emit('server:tempRoom:joined', { roomId: id, name });
        recordAudit({ type: 'voice.temp-room.created', actor: participant.name, serverId: fresh.id, detail: name });
        safeAck(ack, { ok: true, room: { id, name, creatorName: participant.name, memberCount: 1, members: [{ id: socket.id, name: participant.name, badges: ownerBadgesFor({ name: participant.name, deviceId: serverMembership.deviceId }) }] }, tempRooms: listTempRooms(fresh.id) });
      } catch (error) {
        console.error('server:tempRoom:create failed', error);
        safeAck(ack, { ok: false, error: 'room-failed' });
      }
    });

    socket.on('server:tempRoom:join', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'tempRoomRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const roomId = String(payload.roomId || '');
        const room = tempRooms.get(fresh.id)?.get(roomId);
        if (!room) return safeAck(ack, { ok: false, error: 'room-not-found' });
        if (serverMembership.tempRoomId === roomId) {
          return safeAck(ack, { ok: true, roomId, name: room.name });
        }
        leaveServerTempRoom();
        leaveServerVoice();
        room.members.add(socket.id);
        serverMembership.tempRoomId = roomId;
        socket.data.serverTempRoomId = roomId;
        socket.data.serverVoiceChannelId = null;
        trackTemp(fresh.id, roomId, socket.id, { id: socket.id, name: serverMembership.participant.name, deviceId: serverMembership.deviceId, activity: serverMembership.participant.activity || null });
        socket.join(tempChannelFor(fresh.id, roomId));
        socket.to(tempChannelFor(fresh.id, roomId)).emit('server:peer:joined', { participant: { id: socket.id, name: serverMembership.participant.name, activity: publicActivity(serverMembership.participant.activity), badges: ownerBadgesFor({ name: serverMembership.participant.name, deviceId: serverMembership.deviceId }) } });
        socket.to(tempChannelFor(fresh.id, roomId)).emit('server:voice:connect', { id: socket.id, name: serverMembership.participant.name });
        emitTempRooms(fresh.id);
        emitVoiceOccupancy(fresh.id);
        safeAck(ack, { ok: true, roomId, name: room.name });
      } catch (error) {
        console.error('server:tempRoom:join failed', error);
        safeAck(ack, { ok: false, error: 'room-failed' });
      }
    });

    socket.on('server:tempRoom:leave', (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      leaveServerTempRoom();
      safeAck(ack, { ok: true });
    });

    socket.on('server:tempRoom:rename', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'tempRoomRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const roomId = String(payload.roomId || '');
        const room = tempRooms.get(fresh.id)?.get(roomId);
        if (!room) return safeAck(ack, { ok: false, error: 'room-not-found' });
        // Only the person who created the room may rename it.
        if (room.creatorDeviceId !== serverMembership.deviceId) return safeAck(ack, { ok: false, error: 'not-creator' });
        room.name = cleanTempRoomName(payload.name, room.name);
        emitTempRooms(fresh.id);
        io.to(serverChannelFor(fresh.id)).emit('server:tempRoom:renamed', { roomId, name: room.name });
        safeAck(ack, { ok: true, name: room.name });
      } catch (error) {
        console.error('server:tempRoom:rename failed', error);
        safeAck(ack, { ok: false, error: 'room-failed' });
      }
    });

    socket.on('server:tempRoom:delete', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'tempRoomRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        // v15.24 review: a removed member kept a stale closure and could
        // still delete temp rooms they created before being kicked.
        if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        const roomId = String(payload.roomId || '');
        const serverId = fresh.id;
        const room = tempRooms.get(serverId)?.get(roomId);
        if (!room) return safeAck(ack, { ok: false, error: 'room-not-found' });
        if (room.creatorDeviceId !== serverMembership.deviceId && !servers.hasPermission(fresh, serverMembership.deviceId, 'moderate_members')) {
          return safeAck(ack, { ok: false, error: 'not-creator' });
        }
        // Evict everyone else in the room, then drop it even if non-empty:
        // the creator closing the room ends it for everyone.
        const members = [...room.members];
        tempRooms.get(serverId)?.delete(roomId);
        if (!tempRooms.get(serverId)?.size) tempRooms.delete(serverId);
        for (const mid of members) {
          try { sfu?.removePeer?.(tempChannelFor(serverId, roomId), mid); } catch { /* ignore */ }
          const target = io.sockets.sockets.get(mid);
          if (target && target.data.serverTempRoomId === roomId) {
            target.data.serverTempRoomId = null;
            untrackTemp(serverId, roomId, mid);
            const info = serverOnlineRaw(serverId).find((p) => p.id === mid);
            try { target.emit('server:tempRoom:deleted', { roomId }); } catch { /* ignore */ }
            if (target.id !== socket.id) {
              try { target.leave(tempChannelFor(serverId, roomId)); } catch { /* ignore */ }
              try { target.emit('server:peer:left', { id: mid, name: info?.name || '' }); } catch { /* ignore */ }
            }
          }
        }
        try { socket.leave(tempChannelFor(serverId, roomId)); } catch { /* ignore */ }
        if (serverMembership.tempRoomId === roomId) serverMembership.tempRoomId = null;
        socket.data.serverTempRoomId = null;
        // Creator also leaves occupancy even if socket not in members list.
        untrackTemp(serverId, roomId, socket.id);
        emitTempRooms(serverId);
        emitVoiceOccupancy(serverId);
        io.to(serverChannelFor(serverId)).emit('server:tempRoom:deleted', { roomId });
        safeAck(ack, { ok: true });
      } catch (error) {
        console.error('server:tempRoom:delete failed', error);
        safeAck(ack, { ok: false, error: 'room-failed' });
      }
    });

    socket.on('server:voice:join', async (payload = {}, ack) => {
      try {
        if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
        if (!allowRateFor(socket, 'serverVoiceRate', 10)) return safeAck(ack, { ok: false, error: 'rate-limited' });
        const fresh = servers.get(serverMembership.server.id);
        if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
        serverMembership.server = fresh;
        if (!servers.isMember(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
        if (servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'banned' });
        const channelId = String(payload.channelId || '');
        if (!isValidChannelId(channelId)) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        const channel = fresh.channels.find((c) => c.id === channelId && c.type === 'voice');
        if (!channel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
        if (serverMembership.voiceChannelId === channelId) {
          return safeAck(ack, { ok: true, channelId });
        }
        leaveServerTempRoom();
        // M10: emit peer:left on the old channel on switch (was silent leave).
        if (serverMembership.voiceChannelId) {
          const oldId = serverMembership.voiceChannelId;
          try { sfu?.removePeer?.(voiceChannelFor(fresh.id, oldId), socket.id); } catch { /* ignore */ }
          untrackVoice(fresh.id, oldId, socket.id);
          socket.to(voiceChannelFor(fresh.id, oldId)).emit('server:peer:left', { id: socket.id, name: serverMembership.participant.name });
          socket.leave(voiceChannelFor(fresh.id, oldId));
          emitVoiceOccupancy(fresh.id);
        }
        serverMembership.voiceChannelId = channelId;
        socket.data.serverVoiceChannelId = channelId;
        socket.data.serverTempRoomId = null;
        trackVoice(fresh.id, channelId, socket.id, { id: socket.id, name: serverMembership.participant.name, deviceId: serverMembership.deviceId, activity: serverMembership.participant.activity || null });
        socket.join(voiceChannelFor(fresh.id, channelId));
        socket.to(voiceChannelFor(fresh.id, channelId)).emit('server:peer:joined', {
          participant: { id: socket.id, name: serverMembership.participant.name, activity: publicActivity(serverMembership.participant.activity), badges: ownerBadgesFor({ name: serverMembership.participant.name, deviceId: serverMembership.deviceId }) }
        });
        // Tell existing voice members to connect to the newcomer (P2P: the
        // server only relays signaling, media goes browser-to-browser).
        socket.to(voiceChannelFor(fresh.id, channelId)).emit('server:voice:connect', { id: socket.id, name: serverMembership.participant.name });
        emitVoiceOccupancy(fresh.id);
        safeAck(ack, { ok: true, channelId });
      } catch (error) {
        console.error('server:voice:join failed', error);
        safeAck(ack, { ok: false, error: 'voice-failed' });
      }
    });

    socket.on('server:presence', (payload = {}) => {
      if (!serverMembership) return;
      if (!allowRateFor(socket, 'presenceRate', PRESENCE_RATE_MAX)) return;
      // v15.23 review: re-verify membership fresh — a removed/banned
      // member's cached membership must stop working immediately.
      const freshServer = servers?.get(serverMembership.server.id);
      if (!freshServer || !servers.isMember(freshServer, serverMembership.deviceId) || servers.isBanned(freshServer, serverMembership.deviceId)) return;
      const participant = serverMembership.participant;
      participant.micOn = asBoolean(payload.micOn);
      participant.cameraOn = asBoolean(payload.cameraOn);
      participant.screenOn = asBoolean(payload.screenOn);
      participant.deafened = asBoolean(payload.deafened);
      let room = serverChannelFor(serverMembership.server.id);
      if (serverMembership.tempRoomId) room = tempChannelFor(serverMembership.server.id, serverMembership.tempRoomId);
      else if (serverMembership.voiceChannelId) room = voiceChannelFor(serverMembership.server.id, serverMembership.voiceChannelId);
      io.to(room).emit('server:peer:updated', { id: participant.id, name: participant.name, micOn: participant.micOn, cameraOn: participant.cameraOn, screenOn: participant.screenOn, deafened: participant.deafened, activity: publicActivity(participant.activity), memberId: servers.memberIdFor(serverMembership.deviceId), badges: ownerBadgesFor({ name: participant.name, deviceId: serverMembership.deviceId }) });
    });

    socket.on('server:soundboard:play', (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (!allowRateFor(socket, 'boardRate', SOUNDBOARD_MAX_PER_5S)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      // v15.23 review: fresh membership check (cached membership can outlive a kick/ban).
      const freshServer = servers.get(serverMembership.server.id);
      if (!freshServer || !servers.isMember(freshServer, serverMembership.deviceId) || servers.isBanned(freshServer, serverMembership.deviceId)) {
        return safeAck(ack, { ok: false, error: 'not-member' });
      }
      const id = String(payload?.id ?? '');
      if (SOUNDBOARD_SET.has(id)) {
        io.to(serverChannelFor(serverMembership.server.id)).emit('server:soundboard:play', {
          id, from: socket.id, name: serverMembership.participant.name
        });
        return safeAck(ack, { ok: true });
      }
      // Permanent server custom sound (uploaded via POST /:id/soundboard).
      const fresh = servers.get(serverMembership.server.id);
      const custom = fresh?.customSounds?.find((s) => s.id === id);
      if (!custom) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      io.to(serverChannelFor(serverMembership.server.id)).emit('server:soundboard:play', {
        id: custom.id, custom: true, url: custom.url, imageUrl: custom.imageUrl || '',
        emojiId: custom.emojiId, name: serverMembership.participant.name,
        from: socket.id
      });
      safeAck(ack, { ok: true });
    });

    socket.on('server:soundboard:deleteCustom', async (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (!allowRateFor(socket, 'boardRate', SOUNDBOARD_MAX_PER_5S)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = servers.get(serverMembership.server.id);
      if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
      // v15.24 review: same stale-closure gap — a removed member could
      // still delete sounds they had added (addedById path bypassed admin).
      if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) return safeAck(ack, { ok: false, error: 'not-member' });
      const target = fresh.customSounds?.find((s) => s.id === String(payload?.id ?? ''));
      if (!target) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      const canManageBoard = servers.hasPermission(fresh, serverMembership.deviceId, 'manage_settings');
      if (target.addedById !== serverMembership.deviceId && !canManageBoard) return safeAck(ack, { ok: false, error: 'not-admin' });
      const removed = await servers.removeCustomSound(fresh.id, target.id);
      if (!removed) return safeAck(ack, { ok: false, error: 'invalid-sound' });
      // Delete the files (board dir holds audio + optional cover image).
      try {
        const { promises: fsp } = await import('node:fs');
        const base = servers.uploadsDir || 'uploads';
        for (const u of [removed.url, removed.imageUrl]) {
          const file = String(u || '').split('/').pop();
          if (file && !file.includes('..') && !file.includes('\\') && !file.includes('/')) {
            try { await fsp.unlink(`${base}/server-${fresh.id}/board/${file}`); } catch { /* already gone */ }
          }
        }
      } catch { /* best effort */ }
      io.to(serverChannelFor(fresh.id)).emit('server:soundboard:deleted', { id: target.id });
      safeAck(ack, { ok: true });
    });

    socket.on('server:reaction:send', (payload = {}) => {
      if (!serverMembership) return;
      if (!allowRateFor(socket, 'floatRate', REACTION_RATE_MAX)) return;
      const freshServer = servers?.get(serverMembership.server.id);
      if (!freshServer || !servers.isMember(freshServer, serverMembership.deviceId) || servers.isBanned(freshServer, serverMembership.deviceId)) return;
      const raw = String(payload.emoji ?? '');
      if (!isAllowedFloatingReaction(raw)) return;
      io.to(serverChannelFor(serverMembership.server.id)).emit('server:reaction:receive', {
        id: socket.id, name: serverMembership.participant.name, emoji: normalizeFloatingReaction(raw)
      });
    });

    socket.on('server:typing', (payload = {}) => {
      if (!serverMembership) return;
      if (!allowRateFor(socket, 'typingRate', TYPING_RATE_MAX)) return;
      const freshServer = servers?.get(serverMembership.server.id);
      if (!freshServer || !servers.isMember(freshServer, serverMembership.deviceId) || servers.isBanned(freshServer, serverMembership.deviceId)) return;
      socket.to(serverChannelFor(serverMembership.server.id)).emit('server:typing', {
        id: socket.id, name: serverMembership.participant.name, typing: asBoolean(payload.typing)
      });
    });

    /* -------- v15.3: mediasoup SFU signalling --------
     * The client never names a scope: it is derived from this socket's
     * room / voice-channel / temp-room membership, so a client cannot
     * join, produce into, or consume from a scope it is not inside. */

    function sfuError(error) {
      const message = String(error?.message || '');
      return message.startsWith('sfu-') ? message : 'sfu-failed';
    }

    socket.on('sfu:join', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuJoinRate', SFU_JOIN_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      try {
        const joined = await sfu.join(scopeId, socket.id);
        if (!joined?.ok) return safeAck(ack, joined || { ok: false, error: 'sfu-unavailable' });
        return safeAck(ack, { ok: true, scopeId, rtpCapabilities: joined.rtpCapabilities, peers: joined.peers || [] });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:create-transport', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuTransportRate', SFU_TRANSPORT_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      const direction = payload.direction === 'send' ? 'send' : payload.direction === 'recv' ? 'recv' : '';
      if (!direction) return safeAck(ack, { ok: false, error: 'sfu-invalid-direction' });
      try {
        const params = await sfu.createTransport(scopeId, socket.id, direction);
        return safeAck(ack, { ok: true, ...params });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:connect-transport', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuTransportRate', SFU_TRANSPORT_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      const direction = payload.direction === 'send' ? 'send' : payload.direction === 'recv' ? 'recv' : '';
      if (!direction || !payload.dtlsParameters || typeof payload.dtlsParameters !== 'object') {
        return safeAck(ack, { ok: false, error: 'sfu-invalid-transport' });
      }
      try {
        const connected = await sfu.connectTransport(scopeId, socket.id, { direction, dtlsParameters: payload.dtlsParameters });
        return safeAck(ack, connected || { ok: true });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:produce', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuProduceRate', SFU_PRODUCE_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      try {
        const producer = await sfu.produce(scopeId, socket.id, {
          kind: String(payload.kind || ''),
          rtpParameters: payload.rtpParameters,
          appData: payload.appData
        });
        return safeAck(ack, { ok: true, id: producer.id, kind: producer.kind, appData: producer.appData || {} });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:consume', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuConsumeRate', SFU_CONSUME_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      try {
        const consumed = await sfu.consume(scopeId, socket.id, {
          producerId: String(payload.producerId || ''),
          rtpCapabilities: payload.rtpCapabilities
        });
        return safeAck(ack, { ok: true, params: consumed.params });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:resume-consumer', async (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuResumeRate', SFU_RESUME_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      try {
        const resumed = await sfu.resumeConsumer(scopeId, socket.id, String(payload.consumerId || ''));
        return safeAck(ack, resumed || { ok: true });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:close-producer', (payload = {}, ack) => {
      if (!allowRateFor(socket, 'sfuProduceRate', SFU_PRODUCE_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      if (!sfu) return safeAck(ack, { ok: false, error: 'sfu-unavailable' });
      const scopeId = currentSfuScope();
      if (!scopeId) return safeAck(ack, { ok: false, error: 'sfu-no-voice-scope' });
      try {
        const closed = sfu.closeProducer(scopeId, socket.id, String(payload.producerId || ''));
        return safeAck(ack, { ok: true, closed: Boolean(closed) });
      } catch (error) {
        return safeAck(ack, { ok: false, error: sfuError(error) });
      }
    });

    socket.on('sfu:leave', (payload = {}, ack) => {
      try { sfu?.removePeerEverywhere?.(socket.id); } catch { /* ignore */ }
      return safeAck(ack, { ok: true });
    });

    /* -------- v15.3: synchronized /play controls -------- */

    function cleanPlayControl(payload = {}) {
      const action = String(payload.action || '');
      if (!PLAY_CONTROL_ACTIONS.has(action)) return null;
      const position = Number(payload.position);
      return {
        action,
        ...(Number.isFinite(position) ? { position: Math.max(0, Math.min(24 * 60 * 60, position)) } : {}),
        ...(payload.id ? { id: String(payload.id).slice(0, 80) } : {}),
        ...(payload.playStateId ? { playStateId: String(payload.playStateId).slice(0, 80) } : {})
      };
    }

    socket.on('media:play:stop', (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!allowRateFor(socket, 'playControlRate', PLAY_CONTROL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const room = membership.room;
      const stopped = stopPlayState(roomPlayStates, room.code, String(payload.id || payload.playStateId || ''));
      if (stopped) io.to(channelFor(room.code)).emit('media:play:stop', { id: stopped.id, byName: membership.participant.name });
      return safeAck(ack, { ok: true, stopped: Boolean(stopped), ...(stopped ? { id: stopped.id } : {}) });
    });

    socket.on('media:play:control', (payload = {}, ack) => {
      if (!membership) return safeAck(ack, { ok: false, error: 'not-in-room' });
      if (!allowRateFor(socket, 'playControlRate', PLAY_CONTROL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const room = membership.room;
      const control = cleanPlayControl(payload);
      if (!control) return safeAck(ack, { ok: false, error: 'invalid-control' });
      const state = roomPlayStates.get(room.code);
      if (!state) return safeAck(ack, { ok: false, error: 'not-playing' });
      const wantedId = control.playStateId || control.id || '';
      if (wantedId && wantedId !== state.id) return safeAck(ack, { ok: false, error: 'stale-play' });
      const relay = { ...control, playStateId: state.id, id: state.id, byName: membership.participant.name, at: Date.now() };
      io.to(channelFor(room.code)).emit('media:play:control', relay);
      return safeAck(ack, { ok: true, control: relay });
    });

    socket.on('server:media:play:stop', (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (!allowRateFor(socket, 'playControlRate', PLAY_CONTROL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = servers.get(serverMembership.server.id);
      if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
      serverMembership.server = fresh;
      if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) {
        return safeAck(ack, { ok: false, error: 'not-member' });
      }
      const channelId = String(payload.channelId || '');
      const channel = fresh.channels.find((c) => c.id === channelId && c.type === 'text');
      if (!channel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
      const stopped = stopPlayState(serverPlayStates, `${fresh.id}:${channelId}`, String(payload.id || payload.playStateId || ''));
      if (stopped) {
        io.to(serverChannelFor(fresh.id)).emit('server:media:play:stop', {
          id: stopped.id,
          channelId,
          byName: serverMembership.participant.name
        });
      }
      return safeAck(ack, { ok: true, stopped: Boolean(stopped), channelId, ...(stopped ? { id: stopped.id } : {}) });
    });

    socket.on('server:media:play:control', (payload = {}, ack) => {
      if (!servers || !serverMembership) return safeAck(ack, { ok: false, error: 'not-in-server' });
      if (!allowRateFor(socket, 'playControlRate', PLAY_CONTROL_RATE_MAX)) return safeAck(ack, { ok: false, error: 'rate-limited' });
      const fresh = servers.get(serverMembership.server.id);
      if (!fresh) return safeAck(ack, { ok: false, error: 'server-not-found' });
      serverMembership.server = fresh;
      if (!servers.isMember(fresh, serverMembership.deviceId) || servers.isBanned(fresh, serverMembership.deviceId)) {
        return safeAck(ack, { ok: false, error: 'not-member' });
      }
      const channelId = String(payload.channelId || '');
      const channel = fresh.channels.find((c) => c.id === channelId && c.type === 'text');
      if (!channel) return safeAck(ack, { ok: false, error: 'channel-not-found' });
      const control = cleanPlayControl(payload);
      if (!control) return safeAck(ack, { ok: false, error: 'invalid-control' });
      const state = serverPlayStates.get(`${fresh.id}:${channelId}`);
      if (!state) return safeAck(ack, { ok: false, error: 'not-playing' });
      const wantedId = control.playStateId || control.id || '';
      if (wantedId && wantedId !== state.id) return safeAck(ack, { ok: false, error: 'stale-play' });
      const relay = {
        ...control,
        playStateId: state.id,
        id: state.id,
        channelId,
        byName: serverMembership.participant.name,
        at: Date.now()
      };
      io.to(serverChannelFor(fresh.id)).emit('server:media:play:control', relay);
      return safeAck(ack, { ok: true, control: relay });
    });

    // WebRTC signaling is relayed peer-to-peer. Each pair of participants uses
    // two "channels": media (mic + camera) and screen (screen share).
    // Works for standalone rooms AND server voice channels (separate systems,
    // one relay rule each).
    for (const eventName of ['webrtc:offer', 'webrtc:answer', 'webrtc:ice']) {
      socket.on(eventName, (payload = {}) => {
        const inRoom = membership && membership.room.participants.has(String(payload.to ?? ''));
        const inServerVoice = serverMembership && (serverMembership.voiceChannelId || serverMembership.tempRoomId) && (() => {
          const target = io.sockets.sockets.get(String(payload.to ?? ''));
          if (!target) return false;
          if (!target.data.serverId || target.data.serverId !== serverMembership.server.id) return false;
          if (serverMembership.voiceChannelId && target.data.serverVoiceChannelId === serverMembership.voiceChannelId) return true;
          if (serverMembership.tempRoomId && target.data.serverTempRoomId === serverMembership.tempRoomId) return true;
          return false;
        })();
        if (!inRoom && !inServerVoice) return;
        const bucket = eventName === 'webrtc:ice' ? 'iceRate' : 'signalRate';
        if (!allowRateFor(socket, bucket, eventName === 'webrtc:ice' ? 200 : 40)) return;
        const to = String(payload.to ?? '');
        if (!to) return;

        const channel = payload.channel;
        if (channel !== 'media' && channel !== 'screen') return;

        const message = { from: socket.id, to, channel };

        if (eventName === 'webrtc:ice') {
          if (!payload.candidate || typeof payload.candidate !== 'object') return;
          message.candidate = payload.candidate;
        } else {
          const sdp = payload.sdp;
          if (
            !sdp ||
            typeof sdp !== 'object' ||
            typeof sdp.type !== 'string' ||
            typeof sdp.sdp !== 'string' ||
            sdp.sdp.length > 65536
          ) {
            return;
          }
          message.sdp = { type: sdp.type, sdp: sdp.sdp };
        }

        io.to(to).emit(eventName, message);
      });
    }
  });

  if (voiceReaperIntervalMs > 0) {
    reaperTimer = setInterval(() => {
      reapVoiceChannels().catch((error) => {
        console.error('voice reaper failed', error);
      });
    }, voiceReaperIntervalMs);
    reaperTimer.unref?.();
  }

  return {
    reapVoice: reapVoiceChannels,
    sfu,
    async stop() {
      if (reaperTimer) clearInterval(reaperTimer);
      reaperTimer = null;
      for (const timer of reminderTimers) clearTimeout(timer);
      reminderTimers.clear();
      try { await sfu?.close?.(); } catch { /* ignore */ }
    }
  };
}
