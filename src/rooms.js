import { randomUUID, randomInt, scrypt, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { cleanE2eeEnvelope } from './e2ee.js';
import {
  MAX_MESSAGE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_ROOM_MESSAGES,
  MAX_ROOM_NAME_LENGTH,
  MIN_ROOM_PASSWORD_LENGTH,
  MAX_ROOM_PASSWORD_LENGTH,
  REACTION_EMOJIS,
  CUSTOM_EMOJI_SET,
  MAX_CUSTOM_SOUNDS_PER_ROOM,
  MAX_BOARD_AUDIO_BYTES,
  MAX_BOARD_IMAGE_BYTES,
  hasPathTraversal,
  maxUploadBytesForAttachment
} from './constants.js';
import { DEFAULT_UPLOAD_TTL_MS, collectUploadRefs, sweepUploadDir } from './upload-cleanup.js';
import { cleanDeviceId, hashValue } from './security.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z0-9]{4,12}$/;

export function normalizeCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidCode(code) {
  return CODE_RE.test(code);
}

export function formatCode(code) {
  return code.length === 6 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

export function generateCode(length = 6, random) {
  let code = '';
  if (typeof random === 'function') {
    for (let i = 0; i < length; i += 1) {
      code += CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
    }
    return code;
  }
  for (let i = 0; i < length; i += 1) {
    code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

export function cleanName(value) {
  const name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim();
  return name || 'Guest';
}

// Optional room title. Same hardening as names: strip control + bidi
// tricks, collapse whitespace, cap length. Empty string = untitled room.
export function cleanRoomName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ROOM_NAME_LENGTH)
    .trim();
}

// Optional room password. Never stored in the clear — only a scrypt hash.
// null/'' = no password (the room stays open). 4..128 chars after trim.
export function cleanRoomPassword(value) {
  const password = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!password) return null;
  if (password.length < MIN_ROOM_PASSWORD_LENGTH || password.length > MAX_ROOM_PASSWORD_LENGTH) return undefined; // invalid
  return password;
}

// Client-declared device class (shown next to names). Whitelist only —
// never trust arbitrary strings into broadcasts.
export function cleanDeviceType(value) {
  return ['phone', 'pc', 'tablet'].includes(value) ? value : '';
}

const scryptAsync = (password, salt) =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt.toString('hex'));
  return { passwordSalt: salt.toString('hex'), passwordHash: key.toString('hex') };
}

function buffersEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'hex');
  const right = Buffer.from(String(b ?? ''), 'hex');
  if (!left.length || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// v15.24 review: hasPathTraversal now lives in constants.js (shared with
// servers.js/realtime.js); re-exported here for existing importers.
export { hasPathTraversal } from './constants.js';

export function cleanMessageText(value) {
  const text = String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
  return text.slice(0, MAX_MESSAGE_LENGTH);
}

export function isAllowedReaction(emoji) {
  return REACTION_EMOJIS.includes(String(emoji));
}

// Floating reactions are custom site emoji ids too. The legacy
// "custom:<id>" form is normalized; Unicode emojis are never allowed.
export function normalizeFloatingReaction(emoji) {
  const value = String(emoji ?? '');
  return value.startsWith('custom:') ? value.slice(7) : value;
}
export function isAllowedFloatingReaction(emoji) {
  return CUSTOM_EMOJI_SET.has(normalizeFloatingReaction(emoji));
}

export function normalizeCustomSound(raw, code) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  const url = String(raw.url ?? '');
  const prefix = `/uploads/${code}/board/`;
  if (!url.startsWith(prefix) || hasPathTraversal(url)) return null;
  const emojiId = CUSTOM_EMOJI_SET.has(String(raw.emojiId)) ? String(raw.emojiId) : 'star';
  const size = Number(raw.size);
  if (!Number.isFinite(size) || size < 0 || size > MAX_BOARD_AUDIO_BYTES) return null;
  const imageUrl = String(raw.imageUrl ?? '');
  const imagePrefix = `/uploads/${code}/board/`;
  return {
    id: raw.id,
    name: String(raw.name ?? 'Sound').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'Sound',
    emojiId,
    url,
    imageUrl: imageUrl.startsWith(imagePrefix) && !hasPathTraversal(imageUrl) && /\.(png|jpe?g|webp|gif|avif)$/i.test(imageUrl) ? imageUrl : '',
    size,
    mime: String(raw.mime ?? 'audio/mpeg').slice(0, 60),
    addedById: typeof raw.addedById === 'string' ? raw.addedById : '',
    addedBy: typeof raw.addedBy === 'string' ? raw.addedBy.slice(0, MAX_NAME_LENGTH) : '',
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  };
}

export function normalizeStoredMessage(raw, code) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  const e2ee = cleanE2eeEnvelope(raw.e2ee);
  const reactions = {};
  if (raw.reactions && typeof raw.reactions === 'object') {
    for (const [emoji, ids] of Object.entries(raw.reactions)) {
      if (isAllowedReaction(emoji) && Array.isArray(ids)) {
        const cleanIds = ids.filter((id) => typeof id === 'string').slice(0, 50);
        if (cleanIds.length) reactions[emoji] = [...new Set(cleanIds)];
      }
    }
  }
  // Validate stored attachments like new sends (no arbitrary URLs).
  let attachment = null;
  if (raw.attachment && typeof raw.attachment === 'object' && code) {
    const url = String(raw.attachment.url ?? '');
    const prefix = `/uploads/${code}/`;
    const size = Number(raw.attachment.size);
    const attName = String(raw.attachment.name ?? 'File').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || 'File';
    const attMime = String(raw.attachment.mime ?? 'application/octet-stream').slice(0, 100);
    // v15.24 review: stored attachments use the same per-type budget as a
    // live send — the old flat 8 MB cap silently dropped stored videos
    // (allowed up to 100 MB live) on reload.
    if (url.startsWith(prefix) && !hasPathTraversal(url) && Number.isFinite(size) && size >= 0
      && size <= maxUploadBytesForAttachment({ mime: attMime, name: attName })) {
      attachment = { url, name: attName, size, mime: attMime };
    }
  } else if (raw.attachment && typeof raw.attachment.url === 'string' && !code) {
    attachment = raw.attachment;
  }
  return {
    id: raw.id,
    type: 'text',
    text: typeof raw.text === 'string' ? raw.text.slice(0, MAX_MESSAGE_LENGTH) : '',
    ...(e2ee ? { e2ee } : {}),
    attachment,
    authorId: typeof raw.authorId === 'string' ? raw.authorId : '',
    authorName: typeof raw.authorName === 'string' ? raw.authorName.slice(0, MAX_NAME_LENGTH) : 'Guest',
    authorPictureUrl: typeof raw.authorPictureUrl === 'string' && /^\/uploads\/profiles\/[A-Za-z0-9-]{8,64}\.(?:png|jpg|webp|gif)(?:\?v=\d+)?$/.test(raw.authorPictureUrl)
      ? raw.authorPictureUrl
      : '',
    // Device icon survives reloads; whitelist so stored junk never broadcasts.
    authorDeviceType: ['phone', 'pc', 'tablet'].includes(raw.authorDeviceType) ? raw.authorDeviceType : '',
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    editedAt: Number.isFinite(raw.editedAt) ? raw.editedAt : undefined,
    reactions,
    isGuard: raw.isGuard === true || raw.authorId === 'hush-guard'
  };
}

/**
 * In-memory rooms with a small JSON file per room for chat history.
 * Voice/video media never touches the server; it is peer-to-peer WebRTC.
 */
export class RoomManager {
  #rooms = new Map();
  #saveTimer = null;
  #protectedCodes = new Set();
  #lastUploadSweep = 0;

  constructor({
    dataDir,
    uploadsDir = null,
    maxMessages = MAX_ROOM_MESSAGES,
    idleTtlMs = 30 * 60 * 1000,
    historyTtlMs = 7 * 24 * 60 * 60 * 1000,
    uploadTtlMs = DEFAULT_UPLOAD_TTL_MS,
    roomStore = null,
    now = () => Date.now(),
    log = console
  } = {}) {
    if (!dataDir) throw new Error('RoomManager requires a dataDir');
    this.dataDir = dataDir;
    this.uploadsDir = uploadsDir;
    this.maxMessages = maxMessages;
    this.idleTtlMs = idleTtlMs;
    this.historyTtlMs = historyTtlMs;
    this.uploadTtlMs = uploadTtlMs;
    this.roomStore = roomStore;
    this.now = now;
    this.log = log;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
  }

  async currentRoomCount() {
    return this.#rooms.size;
  }

  /* -------- Site admin (v15.15): summaries + reversible close -------- */

  /** Safe, bounded summaries for the admin dashboard (newest activity first). */
  listSummaries() {
    return [...this.#rooms.values()]
      .map((room) => ({
        code: room.code,
        name: room.name || '',
        participants: room.participants.size,
        participantNames: [...room.participants.values()]
          .map((p) => String(p?.name ?? '').slice(0, 32))
          .filter(Boolean)
          .slice(0, 24),
        messages: Array.isArray(room.messages) ? room.messages.length : 0,
        hasPassword: this.hasPassword(room),
        adminClosed: room.adminClosed === true,
        protected: this.isProtected(room.code),
        createdAt: room.createdAt ?? 0,
        lastActivity: room.lastActivity ?? 0,
        bannedCount: Array.isArray(room.banned) ? room.banned.length : 0,
        customSounds: Array.isArray(room.customSounds) ? room.customSounds.length : 0
      }))
      .sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0));
  }

  /**
   * Close/reopen a room from the site-admin panel. Closing is reversible and
   * non-destructive: history stays saved, new joins are refused with
   * 'room-closed' (see realtime room:join), reopening restores access.
   * Returns false when the room code is unknown.
   */
  async setAdminClosed(rawCode, closed) {
    const code = normalizeCode(rawCode);
    if (!isValidCode(code)) return false;
    let room = this.get(code);
    if (!room) {
      if (!(await this.codeExists(code))) return false;
      room = await this.getOrCreate(code);
    }
    room.adminClosed = closed === true;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  // Server channels are permanent: their history must never be purged
  // by the 7-day idle-history cleanup.
  protectCode(code) {
    const c = normalizeCode(code);
    if (isValidCode(c)) this.#protectedCodes.add(c);
  }

  unprotectCodes(codes = []) {
    for (const code of codes) this.#protectedCodes.delete(normalizeCode(code));
  }

  isProtected(code) {
    return this.#protectedCodes.has(normalizeCode(code));
  }

  async getOrCreate(rawCode) {
    const code = normalizeCode(rawCode);
    if (!isValidCode(code)) throw new Error('invalid-room-code');

    let room = this.#rooms.get(code);
    if (!room) {
      room = {
        code,
        createdAt: this.now(),
        lastActivity: this.now(),
        participants: new Map(),
        messages: [],
        customSounds: [],
        pinnedMessageId: null,
        hostId: null,
        name: '',
        e2ee: { enabled: false, kid: '' },
        adminClosed: false,
        passwordSalt: '',
        passwordHash: '',
        banned: [],
        loaded: false,
        saveChain: Promise.resolve()
      };
      room.loading = this.#load(room)
        .catch((error) => {
          this.log.warn?.(`Could not load room ${code}:`, error.message);
        })
        .finally(() => {
          room.loaded = true;
        });
      this.#rooms.set(code, room);
    }

    await room.loading;
    room.lastActivity = this.now();
    return room;
  }

  /**
   * Non-creating lookup used by timers (reminders, reapers) that must not
   * resurrect an idle room just to post a message into it.
   */
  get(rawCode) {
    const code = normalizeCode(rawCode);
    if (!isValidCode(code)) return null;
    return this.#rooms.get(code) ?? null;
  }

  async codeExists(code) {
    if (this.#rooms.has(code)) return true;
    if (this.roomStore) {
      try {
        const stored = await this.roomStore.loadRoom(code);
        return Boolean(stored);
      } catch {
        return false;
      }
    }
    try {
      await fs.access(this.#file(code));
      return true;
    } catch {
      return false;
    }
  }

  /** True while at least one socket participant is live in the room. */
  hasLiveParticipants(rawCode) {
    return (this.get(rawCode)?.participants?.size || 0) > 0;
  }

  /**
   * Live-room upload membership (v15.28): HTTP uploads (attachments and
   * custom sounds) arrive outside the socket, so they carry the joining
   * participant id and/or the device id. A match against a LIVE
   * participant is required whenever the room has anyone in it; dormant
   * rooms (nobody home) keep the legacy path so old clients and API
   * callers are not locked out all at once.
   */
  hasLiveParticipant(rawCode, { participantId = '', deviceId = '' } = {}) {
    const room = this.get(rawCode);
    if (!room?.participants?.size) return false;
    const claimedId = String(participantId || '').trim().slice(0, 128);
    if (claimedId && room.participants.has(claimedId)) return true;
    const cleanedDevice = cleanDeviceId(deviceId);
    if (!cleanedDevice) return false;
    const deviceHash = hashValue(cleanedDevice, 'device');
    return [...room.participants.values()].some((participant) => participant?.deviceHash === deviceHash);
  }

  async generateUniqueCode(length = 6) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const code = generateCode(length);
      if (!(await this.codeExists(code))) return code;
    }
    return generateCode(length + 2);
  }

  touch(room) {
    room.lastActivity = this.now();
  }

  async enableE2ee(room, kid) {
    if (!/^[a-f0-9]{32}$/.test(String(kid || ''))) return false;
    if (room.e2ee?.enabled) return room.e2ee.kid === kid;
    room.e2ee = { enabled: true, kid };
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  async addMessage(room, message) {
    room.messages.push(message);
    if (room.messages.length > this.maxMessages) {
      room.messages.splice(0, room.messages.length - this.maxMessages);
    }
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return message;
  }

  async pinMessage(room, messageId) {
    const message = room.messages.find((item) => item.id === messageId);
    if (!message) return null;
    room.pinnedMessageId = messageId;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return message;
  }

  async unpinMessage(room) {
    room.pinnedMessageId = null;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  async editMessage(room, messageId, authorId, text, e2ee = null) {
    const message = room.messages.find((item) => item.id === messageId);
    if (!message || message.authorId !== authorId) return null;
    message.text = text;
    if (e2ee) message.e2ee = e2ee;
    else delete message.e2ee;
    message.editedAt = this.now();
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return message;
  }

  async deleteMessage(room, messageId, authorId) {
    const index = room.messages.findIndex((item) => item.id === messageId);
    if (index === -1 || room.messages[index].authorId !== authorId) return false;
    room.messages.splice(index, 1);
    if (room.pinnedMessageId === messageId) room.pinnedMessageId = null;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  async deleteMessageAsAdmin(room, messageId) {
    const index = room.messages.findIndex((item) => item.id === messageId);
    if (index === -1) return false;
    room.messages.splice(index, 1);
    if (room.pinnedMessageId === messageId) room.pinnedMessageId = null;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  async addBan(room, ban) {
    const now = this.now();
    const filtered = (room.banned || []).filter((b) => {
      if (!b) return false;
      const same = (ban.deviceHash && b.deviceHash === ban.deviceHash) || (ban.ipHash && b.ipHash === ban.ipHash);
      if (same) return false;
      return (b.until ?? Infinity) > now;
    });
    room.banned = [...filtered, ban].slice(-200);
    room.lastActivity = now;
    await this.#queueSave(room);
    return ban;
  }

  async removeBan(room, { deviceHash, ipHash } = {}) {
    const before = (room.banned || []).length;
    room.banned = (room.banned || []).filter(
      (b) => !((deviceHash && b.deviceHash === deviceHash) || (ipHash && b.ipHash === ipHash))
    );
    if (room.banned.length !== before) await this.#queueSave(room);
    return before - room.banned.length;
  }

  async setHost(room, hostId) {
    room.hostId = hostId;
    await this.#queueSave(room);
  }

  /* -------- Room title + password (v15) -------- */

  // Host-visible room title. Returns the cleaned name ('' = untitled).
  async setRoomName(room, name) {
    room.name = cleanRoomName(name);
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return room.name;
  }

  // Set or replace the password. Only a scrypt hash + salt is ever stored.
  // Throws 'invalid-room-password' for out-of-range values; empty -> remove.
  async setPassword(room, password) {
    const cleaned = cleanRoomPassword(password);
    if (cleaned === undefined) throw new Error('invalid-room-password');
    if (cleaned === null) return this.removePassword(room);
    const { passwordSalt, passwordHash } = await hashPassword(cleaned);
    room.passwordSalt = passwordSalt;
    room.passwordHash = passwordHash;
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  async removePassword(room) {
    room.passwordSalt = '';
    room.passwordHash = '';
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return true;
  }

  hasPassword(room) {
    return Boolean(room.passwordHash && room.passwordSalt);
  }

  // Constant-work comparison: scrypt cost is paid whether or not the guess
  // matches, and the final compare is timing-safe on fixed-size buffers.
  async verifyPassword(room, password) {
    if (!this.hasPassword(room)) return true;
    const cleaned = cleanRoomPassword(password);
    if (!cleaned) return false;
    const key = await scryptAsync(cleaned, room.passwordSalt);
    return buffersEqual(key.toString('hex'), room.passwordHash);
  }

  async toggleReaction(room, messageId, emoji, participantId) {
    const message = room.messages.find((item) => item.id === messageId);
    if (!message) return null;

    message.reactions ||= {};
    const ids = new Set(message.reactions[emoji] || []);
    if (ids.has(participantId)) ids.delete(participantId);
    else if (ids.size < 50) ids.add(participantId);
    else return message.reactions;

    if (ids.size) message.reactions[emoji] = [...ids];
    else delete message.reactions[emoji];

    room.lastActivity = this.now();
    await this.#queueSave(room);
    return message.reactions;
  }

  async addCustomSound(room, sound) {
    room.customSounds ||= [];
    if (room.customSounds.length >= MAX_CUSTOM_SOUNDS_PER_ROOM) return null;
    room.customSounds.push(sound);
    room.lastActivity = this.now();
    await this.#queueSave(room);
    return sound;
  }

  async removeCustomSound(room, soundId) {
    room.customSounds ||= [];
    const index = room.customSounds.findIndex((s) => s.id === soundId);
    if (index === -1) return null;
    const [removed] = room.customSounds.splice(index, 1);
    room.lastActivity = this.now();
    await this.#queueSave(room);
    await this.#deleteSoundFile(room.code, removed);
    return removed;
  }

  async clearCustomSounds(room) {
    room.customSounds ||= [];
    const removed = [...room.customSounds];
    room.customSounds = [];
    room.lastActivity = this.now();
    await this.#queueSave(room);
    for (const sound of removed) await this.#deleteSoundFile(room.code, sound);
    return removed;
  }

  // Custom sounds are ephemeral per room session: when the last person
  // leaves (or the idle room is cleaned up), delete files + metadata
  // completely so nothing lingers on disk.
  async purgeCustomSounds(room) {
    if (!room) return;
    const removed = [...(room.customSounds || [])];
    room.customSounds = [];
    for (const sound of removed) await this.#deleteSoundFile(room.code, sound);
    // Remove the whole board folder even if metadata was already cleared.
    if (this.uploadsDir) {
      try { await fs.rm(path.join(this.uploadsDir, room.code, 'board'), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (removed.length) await this.#queueSave(room);
  }

  async #deleteSoundFile(code, sound) {
    if (!this.uploadsDir) return;
    const remove = async (url) => {
      const file = String(url || '').split('/').pop();
      if (!file || file.includes('..') || file.includes('\\') || file.includes('/')) return;
      try { await fs.unlink(path.join(this.uploadsDir, code, 'board', file)); } catch { /* already gone */ }
    };
    await remove(sound?.url);
    await remove(sound?.imageUrl);
  }

  async cleanup() {
    const now = this.now();
    for (const [code, room] of this.#rooms) {
      if (room.participants.size === 0 && now - room.lastActivity > this.idleTtlMs) {
        await this.purgeCustomSounds(room);
        this.#rooms.delete(code);
      }
    }
    await this.#purgeOldHistory(now);
    // Chat uploads can outlive the message that referenced them. Sweep
    // unreferenced leftovers at most once an hour rather than on every
    // 5-minute idle pass.
    if (now - this.#lastUploadSweep >= 60 * 60 * 1000) {
      this.#lastUploadSweep = now;
      await this.pruneOrphanUploads(now);
    }
  }

  /**
   * Delete upload files that are no longer referenced by any message or
   * custom sound and are older than `uploadTtlMs`. Files still referenced
   * are always kept, even if they are old.
   *
   * @returns {Promise<{removed:number}>}
   */
  async pruneOrphanUploads(now = this.now()) {
    if (!this.uploadsDir) return { removed: 0 };
    let entries;
    try {
      entries = await fs.readdir(this.uploadsDir, { withFileTypes: true });
    } catch {
      return { removed: 0 };
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidCode(entry.name)) continue;
      const code = entry.name;
      if (this.#protectedCodes.has(code)) continue;
      try {
        const referenced = await this.#referencedUploads(code);
        removed += await sweepUploadDir(
          path.join(this.uploadsDir, code),
          referenced,
          now,
          this.uploadTtlMs
        );
      } catch (error) {
        this.log.warn?.(`Could not sweep uploads for room ${code}:`, error.message);
      }
    }
    return { removed };
  }

  // Relative paths under uploads/<code>/ that the room still points at.
  async #referencedUploads(code) {
    const urls = [];
    const room = this.#rooms.get(code);
    let data = null;
    let storedMessages = null;
    if (!room) {
      if (this.roomStore) {
        try {
          const stored = await this.roomStore.loadRoom(code);
          data = stored?.meta || null;
          storedMessages = stored?.messages || null;
        } catch {
          data = null;
        }
      } else {
        try {
          data = JSON.parse(await fs.readFile(this.#file(code), 'utf8'));
        } catch {
          data = null;
        }
      }
    }
    const messages = room?.messages ?? storedMessages ?? (Array.isArray(data?.messages) ? data.messages : []);
    for (const message of messages) {
      if (message?.attachment?.url) urls.push(message.attachment.url);
    }
    const sounds = room?.customSounds ?? (Array.isArray(data?.customSounds) ? data.customSounds : []);
    for (const sound of sounds) {
      if (sound?.url) urls.push(sound.url);
      if (sound?.imageUrl) urls.push(sound.imageUrl);
    }
    return collectUploadRefs(urls, `/uploads/${code}/`);
  }

  startCleanup(intervalMs = 5 * 60 * 1000) {
    if (this.#saveTimer) return;
    this.#saveTimer = setInterval(() => {
      this.cleanup().catch((error) => this.log.warn?.('Room cleanup failed:', error.message));
    }, intervalMs);
    this.#saveTimer.unref?.();
  }

  stopCleanup() {
    if (this.#saveTimer) clearInterval(this.#saveTimer);
    this.#saveTimer = null;
  }

  #applyLoadedData(room, data, messages) {
    if (Number.isFinite(data.createdAt)) room.createdAt = data.createdAt;
    if (typeof data.pinnedMessageId === 'string') room.pinnedMessageId = data.pinnedMessageId;
    if (typeof data.hostId === 'string') room.hostId = data.hostId;
    if (typeof data.name === 'string') room.name = cleanRoomName(data.name);
    room.adminClosed = data.adminClosed === true;
    if (data.e2ee?.enabled === true && /^[a-f0-9]{32}$/.test(String(data.e2ee.kid || ''))) {
      room.e2ee = { enabled: true, kid: data.e2ee.kid };
    }
    // Only accept well-formed hex pair; corrupt data = open room is unsafe,
    // so a malformed hash disables the password (user can re-set it).
    if (
      typeof data.passwordHash === 'string' && /^[0-9a-f]{128}$/.test(data.passwordHash) &&
      typeof data.passwordSalt === 'string' && /^[0-9a-f]{32}$/.test(data.passwordSalt)
    ) {
      room.passwordSalt = data.passwordSalt;
      room.passwordHash = data.passwordHash;
    }
    if (Array.isArray(data.banned)) {
      const now = Date.now();
      room.banned = data.banned
        .filter((b) => b && (b.deviceHash || b.ipHash) && ((b.until ?? Infinity) > now))
        .slice(-200);
    }
    const sourceMessages = Array.isArray(messages) ? messages : (Array.isArray(data.messages) ? data.messages : null);
    if (Array.isArray(sourceMessages)) {
      room.messages = sourceMessages
        .map((m) => normalizeStoredMessage(m, room.code))
        .filter(Boolean)
        .slice(-this.maxMessages);
    }
    if (Array.isArray(data.customSounds)) {
      room.customSounds = data.customSounds
        .map((s) => normalizeCustomSound(s, room.code))
        .filter(Boolean)
        .slice(0, MAX_CUSTOM_SOUNDS_PER_ROOM);
    }
  }

  async #load(room) {
    try {
      if (this.roomStore) {
        const stored = await this.roomStore.loadRoom(room.code);
        if (stored) this.#applyLoadedData(room, stored.meta || {}, stored.messages || []);
        return;
      }
      const raw = await fs.readFile(this.#file(room.code), 'utf8');
      const data = JSON.parse(raw);
      this.#applyLoadedData(room, data, data.messages);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async #queueSave(room) {
    room.saveChain = room.saveChain
      .then(() => this.#write(room))
      .catch((error) => {
        this.log.warn?.(`Could not persist room ${room.code}:`, error.message);
      });
    return room.saveChain;
  }

  #roomMeta(room) {
    return {
      code: room.code,
      createdAt: room.createdAt,
      updatedAt: this.now(),
      pinnedMessageId: room.pinnedMessageId ?? null,
      hostId: room.hostId ?? null,
      name: room.name ?? '',
      e2ee: room.e2ee?.enabled ? room.e2ee : { enabled: false, kid: '' },
      adminClosed: room.adminClosed === true,
      passwordSalt: room.passwordHash ? room.passwordSalt : '',
      passwordHash: room.passwordHash ?? '',
      banned: room.banned ?? [],
      customSounds: room.customSounds ?? [],
      protected: this.#protectedCodes.has(room.code)
    };
  }

  async #write(room) {
    const meta = this.#roomMeta(room);
    if (this.roomStore) {
      await this.roomStore.saveRoom(room.code, meta, room.messages);
      return;
    }
    const payload = JSON.stringify({ ...meta, messages: room.messages });
    const file = this.#file(room.code);
    const temp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, payload, 'utf8');
    await fs.rename(temp, file);
  }

  #file(code) {
    return path.join(this.dataDir, `${code}.json`);
  }

  async #purgeOldHistory(now = this.now()) {
    if (this.roomStore) {
      try {
        const rows = await this.roomStore.listRoomMetas();
        for (const row of rows) {
          const code = String(row?.code || '');
          if (!CODE_RE.test(code)) continue;
          if (this.#protectedCodes.has(code)) continue;
          if (this.#rooms.has(code)) continue;
          const updatedAt = Date.parse(row?.updated_at || '') || 0;
          const createdAt = Number(row?.data?.createdAt) || 0;
          const ageRef = updatedAt || createdAt;
          if (ageRef && now - ageRef > this.historyTtlMs) {
            await this.roomStore.deleteRoom(code);
            if (this.roomStore.deleteFilesForRoom) {
              try { await this.roomStore.deleteFilesForRoom(code); } catch { /* ignore */ }
            }
            if (this.uploadsDir) {
              try { await fs.rm(path.join(this.uploadsDir, code), { recursive: true, force: true }); } catch { /* ignore */ }
            }
          }
        }
      } catch (error) {
        this.log.warn?.('Room store cleanup failed:', error.message);
      }
      // Still clean local temp files below.
    }

    let entries;
    try {
      entries = await fs.readdir(this.dataDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const isHistory = entry.name.endsWith('.json');
      const isTemp = entry.name.includes('.tmp');
      // v15.23 review: ONLY room-history files (<CODE>.json) may be purged.
      // The data dir is shared with accounts.json / hush-store.json /
      // feedback.json / admin-settings.json / servers.json — purging by
      // ".json" alone deleted those once they aged past the TTL.
      if (isHistory && !CODE_RE.test(entry.name.replace(/\.json$/, ''))) continue;
      if (!isHistory && !isTemp) continue;
      // Server channel rooms are permanent and keep their history.
      if (isHistory && this.#protectedCodes.has(entry.name.replace(/\.json$/, ''))) continue;
      const file = path.join(this.dataDir, entry.name);
      try {
        const stat = await fs.stat(file);
        const maxAge = isTemp ? 60 * 60 * 1000 : this.historyTtlMs;
        if (now - stat.mtimeMs > maxAge) {
          await fs.unlink(file);
          // The room itself is gone — ALL of its uploads go with it
          // (chat attachments and the custom soundboard board).
          if (this.uploadsDir && isHistory && !isTemp) {
            const code = entry.name.replace(/\.json$/, '');
            try { await fs.rm(path.join(this.uploadsDir, code), { recursive: true, force: true }); } catch { /* ignore */ }
          }
        }
      } catch {
        // A file can disappear between readdir and stat; ignore it.
      }
    }
  }
}
