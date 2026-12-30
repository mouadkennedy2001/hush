import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';

import express from 'express';
import multer from 'multer';
import { fileTypeFromBuffer, fileTypeFromFile } from 'file-type';
import { Server as SocketServer } from 'socket.io';

import { RoomManager, formatCode, isValidCode, normalizeCode } from './rooms.js';
import { ProfileManager } from './profiles.js';
import { ServerManager, cleanServerName, cleanChannelName, cleanChannelType, cleanEmojiId, cleanDeviceId, cleanInviteCode, isValidServerId, isValidChannelId, normalizeServerCustomSound } from './servers.js';
import { attachRealtime } from './realtime.js';
import { SessionStore, sessions as defaultSessionsStore } from './sessions.js';
import { createSupabaseServerStore } from './supabase-server-store.js';
import { createSupabaseRoomStore } from './supabase-room-store.js';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { createHushStoreStore } from './store-store.js';
import { createPingServer } from '../PING OP/src/server.js';
import { FeedbackStore, DEFAULT_CYCLE_DAYS, DEFAULT_GRACE_DAYS, DEFAULT_MAX_CHECKED, cleanVoterId } from './feedback.js';
import { isGiphyConfigured, searchGifs, trendingGifs, randomGif, getGifById } from './giphy.js';
import { buildIceServers, describeTurn } from './ice.js';
import { createAccountService, cleanAccountDeviceId } from './accounts.js';
import { RoomKeyManager, cleanKeyScopeId, cleanKeyFingerprint, cleanWrappedKey } from './room-keys.js';
import { AnonymizedMetrics } from './metrics.js';
import {
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  maxUploadBytesForAttachment,
  UPLOAD_EXTENSIONS,
  UPLOAD_MIME_TYPES,
  TEXT_UPLOAD_EXTENSIONS,
  SOUNDBOARD_IDS,
  CUSTOM_EMOJI_IDS,
  CUSTOM_EMOJI_SET,
  MAX_CUSTOM_SOUNDS_PER_ROOM,
  MAX_BOARD_AUDIO_BYTES,
  BOARD_AUDIO_EXTENSIONS,
  BOARD_AUDIO_MIME_TYPES,
  MAX_BOARD_IMAGE_BYTES,
  BOARD_IMAGE_EXTENSIONS,
  BOARD_IMAGE_MIME_TYPES,
  MAX_SERVER_ICON_BYTES,
  MAX_CUSTOM_SOUNDS_PER_SERVER,
  UI_SOUND_IDS,
  MIN_ROOM_PASSWORD_LENGTH,
  MAX_ROOM_PASSWORD_LENGTH,
  HUSH_VERSION
} from './constants.js';
import { normalizeCustomSound } from './rooms.js';
import { uploadTtlMsFromEnv } from './upload-cleanup.js';
import { createHushGuard } from './hush-guard-server.js';
import { createAdminRouter, createMaintenanceGuard } from './admin.js';
import { AuditLog } from './audit-log.js';
import { voiceChannelTtlFromEnv, voiceReaperIntervalFromEnv } from './voice-reaper.js';
import { ownerBadgesFor } from './owner-identity.js';
import { parseSteamAppIds, fetchSteamPlayerCounts } from './steam.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// On Vercel the deployment filesystem is read-only except /tmp, and function
// instances are ephemeral: default data/uploads to /tmp there (explicit
// DATA_DIR/UPLOADS_DIR always win). Locally they stay in ./data + ./uploads.
export function onVercel(env = process.env) {
  return Boolean(env.VERCEL && String(env.VERCEL) !== '0');
}

export function defaultDataDir(env = process.env) {
  if (env.DATA_DIR) return env.DATA_DIR;
  return onVercel(env) ? path.join(os.tmpdir(), 'hush-data') : path.join(ROOT, 'data');
}

export function defaultUploadsDir(env = process.env) {
  if (env.UPLOADS_DIR) return env.UPLOADS_DIR;
  return onVercel(env) ? path.join(os.tmpdir(), 'hush-uploads') : path.join(ROOT, 'uploads');
}

function rateLimiter({ windowMs, max, sweepMs = Math.max(windowMs * 4, 60_000) }) {
  const hits = new Map();
  let nextSweep = Date.now() + sweepMs;
  return (req, res, next) => {
    const key = req.ip ?? 'unknown';
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return res.status(429).json({ error: 'rate-limited' });
    }
    recent.push(now);
    hits.set(key, recent);

    // Drop stale buckets periodically so a long-running process does not keep
    // one array per IP address forever.
    if (now >= nextSweep) {
      nextSweep = now + sweepMs;
      for (const [entryKey, times] of hits) {
        const fresh = times.filter((time) => now - time < windowMs);
        if (fresh.length) hits.set(entryKey, fresh);
        else hits.delete(entryKey);
      }
    }

    next();
  };
}

const UPLOAD_UNSAFE_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
// Any executable segment, including double extensions: "report.pdf.exe",
// "invoice.exe.pdf", "shell.sh.txt". The trailing boundary keeps plain names
// such as "budget.js.json" (a JSON file) from being misread as ".js".
const UPLOAD_EXECUTABLE_SEGMENT = /\.(?:exe|com|bat|cmd|sh|bash|ps1|vbs?|js|mjs|cjs|jar|msi|scr|pif|hta|dll|php\d?|jsp|py|rb|pl)(?:$|[.\s])/i;

function normalizeUploadName(name) {
  let value = String(name ?? 'File');
  // NFKC folds full-width and compatibility characters into their ASCII
  // lookalikes before any check, so "ｅｘｅ" cannot slip past a regex.
  try { value = value.normalize('NFKC'); } catch { /* older runtime */ }
  return value.replace(UPLOAD_UNSAFE_CHARS, '').trim();
}

function cleanUploadName(name) {
  return normalizeUploadName(name).replace(/\s+/g, ' ').slice(0, 120) || 'File';
}

// Shared by every multer fileFilter: returns true when a filename contains an
// executable/double extension, traversal, or invisible character abuse.
function dangerousUploadName(name) {
  const normalized = normalizeUploadName(name).toLowerCase();
  if (!normalized) return false;
  if (normalized.includes('/') || normalized.includes('\\') || normalized.includes('..')) return true;
  if (UPLOAD_EXECUTABLE_SEGMENT.test(normalized)) return true;
  return normalized.split(/\s+/).some((segment) => UPLOAD_EXECUTABLE_SEGMENT.test(segment));
}

function hushGuardHttpFailure(result) {
  if (result?.status === 'infected') return { status: 422, error: 'hush-guard-blocked' };
  if (result?.status === 'unavailable') return { status: 503, error: 'hush-guard-unavailable' };
  return null;
}

const UPLOAD_MIME_BY_EXTENSION = new Map([
  ['.png', ['image/png']], ['.jpg', ['image/jpeg']], ['.jpeg', ['image/jpeg']],
  ['.gif', ['image/gif']], ['.webp', ['image/webp']], ['.avif', ['image/avif']],
  ['.pdf', ['application/pdf']],
  ['.zip', ['application/zip', 'application/x-zip-compressed']],
  ['.rar', ['application/x-rar-compressed', 'application/vnd.rar']],
  ['.7z', ['application/x-7z-compressed']],
  ['.tar', ['application/x-tar']],
  ['.gz', ['application/gzip', 'application/x-gzip']],
  ['.mp4', ['video/mp4']], ['.m4v', ['video/mp4', 'video/x-m4v']],
  ['.mov', ['video/quicktime']], ['.webm', ['video/webm', 'audio/webm']],
  ['.ogv', ['video/ogg']],
  ['.mp3', ['audio/mpeg']], ['.wav', ['audio/wav', 'audio/x-wav']],
  ['.ogg', ['audio/ogg']], ['.oga', ['audio/ogg']], ['.opus', ['audio/ogg', 'audio/opus']],
  ['.m4a', ['audio/mp4', 'audio/x-m4a']]
]);
const INLINE_UPLOAD_EXTENSION = /\.(?:png|jpe?g|gif|webp|avif|mp3|wav|ogg|oga|opus|m4a|webm|mp4|m4v|mov|ogv)$/i;
// Text files are served as inert UTF-8 text and displayed inline. The
// extension check is what lets a shared link open readably in a browser
// while still making uploaded HTML/JSON impossible to execute.
const TEXT_UPLOAD_EXTENSION = /\.(?:txt|md|csv|html?|json|log)$/i;

/** Read-through cache for tiny public JSON files (changelogs): re-reads
 *  from disk only when the mtime changes (v15.23 review). */
function createJsonFileCache() {
  const entries = new Map();
  return async function readJsonCached(file) {
    const stat = await fs.stat(file);
    const cached = entries.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.raw;
    const raw = await fs.readFile(file, 'utf8');
    entries.set(file, { mtimeMs: stat.mtimeMs, raw });
    return raw;
  };
}

async function verifiedUploadMime(file, allowedExtensions, allowedMimes) {
  const extension = path.extname(file.originalname).toLowerCase();
  if (!allowedExtensions.has(extension)) return null;

  // Text-like files are validated as UTF-8 text and always reported as
  // text/plain. That keeps uploaded .html/.json inert: even if a browser
  // navigates straight to the file, it can never run script in our origin.
  if (TEXT_UPLOAD_EXTENSIONS.has(extension)) {
    // The size cap is enforced by the caller's maxUploadBytesForAttachment
    // check below (413), so oversized text still reports "too large"
    // rather than "unsupported".
    // v15.23 review: never buffer a whole oversized text file just to
    // sniff it (multer allows up to 100 MB for video) — files over the
    // text cap only get a 64 KB NUL sample; the caller 413s them anyway.
    const declaredSize = Number(file.size) || 0;
    if (declaredSize > MAX_UPLOAD_BYTES) {
      const handle = await fs.open(file.path, 'r');
      try {
        const buffer = Buffer.alloc(64 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (buffer.subarray(0, bytesRead).includes(0)) return null;
      } finally {
        await handle.close();
      }
      return allowedMimes.has('text/plain') ? 'text/plain' : null;
    }
    const bytes = await fs.readFile(file.path);
    if (bytes.includes(0)) return null;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
    return allowedMimes.has('text/plain') ? 'text/plain' : null;
  }

  const detected = await fileTypeFromFile(file.path);
  if (detected) {
    const acceptedForExtension = UPLOAD_MIME_BY_EXTENSION.get(extension) || [];
    if (!acceptedForExtension.includes(detected.mime) || !allowedMimes.has(detected.mime)) return null;
    return detected.mime;
  }

  return null;
}

async function migrateLocalRoomFiles(uploadsDir, roomStore) {
  if (!roomStore) return;
  const contentTypes = new Map([
    ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.avif', 'image/avif'],
    ['.pdf', 'application/pdf'], ['.txt', 'text/plain'], ['.md', 'text/markdown'],
    ['.csv', 'text/csv'], ['.html', 'text/plain'], ['.htm', 'text/plain'],
    ['.json', 'text/plain'], ['.log', 'text/plain'], ['.zip', 'application/zip'],
    ['.rar', 'application/x-rar-compressed'], ['.7z', 'application/x-7z-compressed'],
    ['.tar', 'application/x-tar'], ['.gz', 'application/gzip'],
    ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'],
    ['.oga', 'audio/ogg'], ['.opus', 'audio/opus'], ['.m4a', 'audio/mp4'],
    ['.webm', 'video/webm'],
    ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'],
    ['.ogv', 'video/ogg']
  ]);
  for (const entry of await fs.readdir(uploadsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const code = entry.name.toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) continue;
    const root = path.join(uploadsDir, entry.name);
    const walk = async (directory, relativeDirectory = '') => {
      for (const child of await fs.readdir(directory, { withFileTypes: true })) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
        const localPath = path.join(directory, child.name);
        if (child.isDirectory()) {
          await walk(localPath, relativePath);
        } else if (child.isFile()) {
          const extension = path.extname(child.name).toLowerCase();
          await roomStore.uploadFile(
            code,
            relativePath,
            localPath,
            contentTypes.get(extension) || 'application/octet-stream'
          );
          await fs.unlink(localPath);
        }
      }
    };
    await walk(root);
  }
}

async function migrateLocalServerFiles(uploadsDir, serverStore) {
  if (!serverStore) return;
  const contentTypes = new Map([
    ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.avif', 'image/avif'],
    ['.pdf', 'application/pdf'], ['.txt', 'text/plain'], ['.md', 'text/markdown'],
    ['.csv', 'text/csv'], ['.html', 'text/plain'], ['.htm', 'text/plain'],
    ['.json', 'text/plain'], ['.log', 'text/plain'], ['.zip', 'application/zip'],
    ['.rar', 'application/x-rar-compressed'], ['.7z', 'application/x-7z-compressed'],
    ['.tar', 'application/x-tar'], ['.gz', 'application/gzip'],
    ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'],
    ['.oga', 'audio/ogg'], ['.opus', 'audio/opus'], ['.m4a', 'audio/mp4'],
    ['.webm', 'video/webm'],
    ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'], ['.mov', 'video/quicktime'],
    ['.ogv', 'video/ogg']
  ]);
  for (const entry of await fs.readdir(uploadsDir, { withFileTypes: true })) {
    const match = /^server-(srv_[a-z0-9]{6,20})$/i.exec(entry.name);
    if (!match || !entry.isDirectory()) continue;
    const serverId = match[1];
    const root = path.join(uploadsDir, entry.name);
    const walk = async (directory, relativeDirectory = '') => {
      for (const child of await fs.readdir(directory, { withFileTypes: true })) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
        const localPath = path.join(directory, child.name);
        if (child.isDirectory()) {
          await walk(localPath, relativePath);
        } else if (child.isFile()) {
          const extension = path.extname(child.name).toLowerCase();
          await serverStore.uploadFile(
            serverId,
            relativePath,
            localPath,
            contentTypes.get(extension) || 'application/octet-stream'
          );
          await fs.unlink(localPath);
        }
      }
    };
    await walk(root);
  }
}

export async function createHushServer({
  port = Number(process.env.PORT) || 3000,
  host = process.env.HOST || '0.0.0.0',
  publicDir = path.join(ROOT, 'public'),
  dataDir = defaultDataDir(),
  uploadsDir = defaultUploadsDir(),
  idleTtlMs,
  historyTtlMs,
  log = console,
  serverStore: injectedServerStore,
  roomStore: injectedRoomStore,
  hushStore: injectedHushStore,
  feedbackStore: injectedFeedbackStore,
  accountService: injectedAccounts,
  metrics: injectedMetrics,
  hushGuardMode,
  hushGuardScanner
} = {}) {
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(uploadsDir, { recursive: true });

  // Under `node --test` (NODE_TEST_CONTEXT), never auto-connect ambient
  // SUPABASE_URL/keys to the real cloud project: tests get local storage unless
  // they explicitly inject a store. Prevents polluting production tables/files.
  const isTestRunner = Boolean(process.env.NODE_TEST_CONTEXT);
  const serverStore = injectedServerStore !== undefined
    ? injectedServerStore
    : (isTestRunner ? null : await createSupabaseServerStore({ log }));
  const roomStore = injectedRoomStore !== undefined
    ? injectedRoomStore
    : (!isTestRunner && injectedServerStore === undefined ? await createSupabaseRoomStore({ log }) : null);
  const hushGuard = createHushGuard({ mode: hushGuardMode, scanner: hushGuardScanner || undefined, log });
  // v15.2 audit log: bounded in-memory ring + JSONL file, shared by rooms
  // and servers. Best-effort persistence; never blocks a request.
  const audit = new AuditLog({ dataDir, log });
  await audit.init();
  const readJsonCached = createJsonFileCache();
  const uploadTtlMs = uploadTtlMsFromEnv();
  const rooms = new RoomManager({ dataDir, uploadsDir, idleTtlMs, historyTtlMs, uploadTtlMs, roomStore, log });
  await rooms.init();
  // Servers are a SEPARATE system from rooms: own manager, own storage,
  // own chat files. No room codes involved.
  const servers = new ServerManager({ dataDir, uploadsDir, uploadTtlMs, log, serverStore });
  await servers.init();
  await migrateLocalServerFiles(uploadsDir, serverStore);
  await migrateLocalRoomFiles(uploadsDir, roomStore);
  // Public feedback board: bug reports + feature suggestions, stored on the
  // server (data/feedback.json) so votes are shared by every visitor.
  // Lifecycle defaults: 30-day voting window, 2-day grace, one ✓ winner.
  const feedback = injectedFeedbackStore === undefined
    ? new FeedbackStore({
        dataDir,
        log,
        cycleDays: process.env.HUSH_FEEDBACK_CYCLE_DAYS || DEFAULT_CYCLE_DAYS,
        graceDays: process.env.HUSH_FEEDBACK_GRACE_DAYS || DEFAULT_GRACE_DAYS,
        maxChecked: process.env.HUSH_FEEDBACK_MAX_CHECKED || DEFAULT_MAX_CHECKED,
        adminToken: process.env.HUSH_FEEDBACK_ADMIN_TOKEN || ''
      })
    : injectedFeedbackStore;
  if (feedback && typeof feedback.init === 'function') await feedback.init();
  // Hush Store (v15.8): free catalog + claims live in Supabase when its
  // schema is installed, otherwise in data/hush-store.json. Ownership is
  // keyed by the same deviceId used everywhere else (no accounts).
  const store = injectedHushStore === undefined
    ? await createHushStoreStore({ dataDir, log, ...(isTestRunner ? { env: {} } : {}) })
    : injectedHushStore;
  if (store && typeof store.init === 'function') await store.init();
  // Accounts/sessions/devices (v15.12): Supabase Auth when configured,
  // local scrypt fallback otherwise. Metrics are allowlisted counters
  // only — no user content ever enters them.
  const metrics = injectedMetrics || new AnonymizedMetrics();
  const accounts = injectedAccounts === undefined
    ? createAccountService({ dataDir, log, metrics, ...(isTestRunner ? { env: {} } : {}) })
    : injectedAccounts;
  if (accounts && typeof accounts.init === 'function') await accounts.init();
  const roomKeys = new RoomKeyManager();
  // Full sessions (A1): opaque tokens bound to deviceId+serverId. Tests may
  // inject their own store; production uses a process-global store.
  const sessions = defaultSessionsStore;
  // Helper: a valid token always wins over a client-supplied deviceId.
  const reqDeviceId = (req, fallbackDeviceId = null, serverId = null) => {
    const token = req.headers?.['x-session-token'] || req.body?.sessionToken || req.query?.sessionToken || '';
    const { deviceId, via } = sessions.resolve({ sessionToken: token, deviceId: fallbackDeviceId, serverId });
    return via === 'none' ? '' : deviceId;
  };
  const requireServerSession = (req, res, next) => {
    const token = req.get('X-Session-Token') || req.body?.sessionToken || '';
    const session = sessions.verify(token, req.params.id);
    if (!session) return res.status(401).json({ error: 'session-required' });
    req.serverSession = session;
    next();
  };
  const app = express();
  const server = http.createServer(app);
  // PING OP v1.6 hardening: TCP_NODELAY (setNoDelay) + short keep-alive (see PING OP/src/server.js).
  const pingOpServer = createPingServer();
  pingOpServer.applyHardening(server);
  // Large uploads legitimately take minutes on slow connections. Node's
  // default 5-minute requestTimeout aborts them mid-body with a 408, which
  // is a common cause of "large video upload failed". Allow 30 minutes
  // for the request body. Set these AFTER the PING OP hardening so our
  // values are not overwritten.
  server.requestTimeout = 30 * 60 * 1000;
  server.headersTimeout = 60 * 1000;
  server.timeout = 0;
  const io = new SocketServer(server, {
    maxHttpBufferSize: 256_000,
    // Faster dead-peer detection = quicker reconnect + fresher ping.
    pingInterval: 5000,
    pingTimeout: 8000,
    transports: ['websocket', 'polling'],
    // PING OP v1.6: perframe deflate adds CPU + jitter to every tiny ping
    // frame. Latency probes are tiny and chat is already compact, so turning
    // compression off is a net win for RTT stability.
    perMessageDeflate: false,
    httpCompression: false,
    cors: { origin: false },
    allowRequest(req, callback) {
      const origin = req.headers.origin;
      if (!origin) return callback(null, true);
      try {
        const requestHost = req.headers.host;
        callback(null, Boolean(requestHost) && new URL(origin).host.toLowerCase() === requestHost.toLowerCase());
      } catch {
        callback(null, false);
      }
    }
  });

  const redisUrl = (process.env.HUSH_REDIS_URL || process.env.REDIS_URL || '').trim();
  let redisPub = null;
  let redisSub = null;
  if (redisUrl) {
    redisPub = new Redis(redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
    redisSub = redisPub.duplicate();
    redisPub.on('error', (error) => log.warn?.('Redis pub error:', error.message));
    redisSub.on('error', (error) => log.warn?.('Redis sub error:', error.message));
    io.adapter(createAdapter(redisPub, redisSub));
    log.info?.('Socket.IO Redis adapter enabled.');
  }

  // PING OP socket echo lives in the library; realtime owns everything else.
  const pingVersion = pingOpServer.getStats()?.version || '1.6.0';
  pingOpServer.attach(io);
  io.engine?.on?.('connection', (engineSocket) => {
    try { engineSocket.transport?.socket?.setNoDelay?.(true); } catch { /* ignore */ }
  });
  const attachParams = {
    rooms,
    servers,
    sessions,
    audit,
    metrics,
    guard: hushGuard,
    version: HUSH_VERSION,
    pingVersion,
    voiceChannelTtlMs: voiceChannelTtlFromEnv(),
    voiceReaperIntervalMs: voiceReaperIntervalFromEnv()
  };
  const realtime = attachRealtime(io, attachParams);
  const voiceLifecycle = {
    channelTtlMs: attachParams.voiceChannelTtlMs,
    reaperIntervalMs: attachParams.voiceReaperIntervalMs
  };

  app.disable('x-powered-by');
  // H3: only trust X-Forwarded-For when we know we are behind a proxy.
  // Default 0 = use socket/req IP directly (spoof-proof for direct exposure).
  // Behind a known proxy set HUSH_TRUST_PROXY=1.
  app.set('trust proxy', process.env.HUSH_TRUST_PROXY === '1' ? 1 : 0);

  app.use((req, res, next) => {
    const discordEnabled = Boolean(String(process.env.DISCORD_CLIENT_ID || '').trim());
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Discord Activities run inside a discord.com iframe. Only relax framing
    // when DISCORD_CLIENT_ID is explicitly configured.
    if (!discordEnabled) res.setHeader('X-Frame-Options', 'DENY');
    // HSTS: browsers ignore it on plain-http localhost, but behind HTTPS
    // (reverse proxy / direct TLS) it pins the origin to HTTPS for a year.
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Origin-Agent-Cluster', '?1');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader(
      'Permissions-Policy',
      'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()'
    );
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        // AudioWorklet modules (mic ev2) are module scripts loaded from
        // 'self'; the explicit worker-src keeps them allowed in browsers
        // that classify worklets as workers.
        "worker-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com",
        // v12: https: images ONLY (no script). This is the error/-folder
        // fix: the old `img-src 'self' data: blob:` blocked every external
        // GIF (Giphy/Tenor/direct .gif), so chat showed a tiny broken
        // "GIF" icon. An <img> cannot execute script and object-src stays
        // 'none', so allowing https images does not open XSS — scripts
        // still come only from 'self'.
        "img-src 'self' data: blob: https:",
        // /play (v15.3): uploaded/direct media may be remote https URLs, and
        // YouTube plays through a synchronized nocookie iframe only.
        "media-src 'self' blob: https:",
        "frame-src https://www.youtube.com https://www.youtube-nocookie.com",
        discordEnabled
          ? "connect-src 'self' ws: wss: https://discord.com https://*.discord.com"
          : "connect-src 'self' ws: wss:",
        "object-src 'none'",
        discordEnabled
          ? 'frame-ancestors https://discord.com https://*.discord.com'
          : "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'"
      ].join('; ')
    );
    next();
  });

  // Global IP rate limit (light) to blunt HTTP floods.
  app.use(rateLimiter({ windowMs: 60_000, max: 300 }));

  app.use(express.json({ limit: '64kb' }));

  // Same-origin guard for API writes (Origin header when present must match Host).
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (origin) {
      try {
        const url = new URL(origin);
        if (url.host !== req.headers.host) return res.status(403).json({ error: 'forbidden-origin' });
      } catch {
        return res.status(403).json({ error: 'forbidden-origin' });
      }
    }
    next();
  });

  // Site-admin panel (v15.15): unified, key-encrypted management for every
  // deployment (localhost + Render + Vercel) at /admin + /api/admin/*.
  // Mounted after the same-origin guard; every route except the public
  // announcement requires the HMAC admin session (see src/admin.js).
  const adminPanel = createAdminRouter({
    rooms,
    servers,
    feedback,
    audit,
    metrics,
    accounts,
    store,
    dataDir,
    log,
    version: HUSH_VERSION,
    uploadsDir,
    serverStore,
    healthExtra: () => ({
      ping: pingOpServer.getStats(),
      guard: hushGuard.stats(),
      voice: voiceLifecycle,
      sfu: realtime.sfu ? realtime.sfu.stats() : { enabled: false, workers: 0, rooms: 0, peers: 0, producers: 0, consumers: 0 }
    })
  });
  await adminPanel.settings.init();
  app.locals.io = io;
  app.use('/api/admin', adminPanel.router);
  const adminMaintenanceGuard = createMaintenanceGuard(adminPanel.settings);

  // PING OP v1.0 HTTP probe (pingOpServer keeps no-store + adds X-Ping-Op).
  app.get('/api/ping', (req, res) => pingOpServer.httpHandler(req, res));

  // PING OP 1.1: clients report aggregated stats so /api/health is real.
  // Numbers only, clamped — never trust client strings (stored-XSS guard).
  const pingStatsLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  app.post('/api/ping/stats', pingStatsLimit, (req, res) => {
    try { pingOpServer.reportStats(req.body || {}); } catch { /* ignore */ }
    res.json({ ok: true });
  });

  // PING OP 1.6: one no-store snapshot for the UI badge / ops dashboards.
  const pingOpReadLimit = rateLimiter({ windowMs: 60_000, max: 120 });
  app.get('/api/ping/op', pingOpReadLimit, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json({ ok: true, version: pingVersion, ...pingOpServer.getStats(), label: pingOpServer.arabicLabel?.() || '' });
    } catch {
      res.status(503).json({ ok: false, error: 'ping-op-unavailable' });
    }
  });

  // ICE servers for WebRTC (STUN + TURN). TURN credentials are short-lived
  // where the provider supports it; no API key or static password for the
  // default relay is exposed here.
  const iceReadLimit = rateLimiter({ windowMs: 60_000, max: 120 });
  app.get('/api/ice', iceReadLimit, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Per-request short-lived TURN credentials (coturn REST/HMAC when a
    // self-hosted TURN is configured; nothing secret reaches the client).
    const turn = describeTurn();
    metrics.record('ice.issued', { backend: turn.backend });
    res.json({ iceServers: buildIceServers(process.env, Date.now(), ''), turn: { backend: turn.backend, ttlSeconds: turn.ttlSeconds } });
  });

  /* -------- Accounts, sessions, devices & room-key epochs (v15.12) -------- */
  const accountAuthLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  const accountReadLimit = rateLimiter({ windowMs: 60_000, max: 120 });
  const accountWriteLimit = rateLimiter({ windowMs: 60_000, max: 60 });
  // v15.14 mail-sending endpoints: much tighter — each hit can send an
  // email and must not be usable to flood an inbox.
  const accountMailLimit = rateLimiter({ windowMs: 60_000, max: 5 });
  const accountResetLimit = rateLimiter({ windowMs: 60_000, max: 10 });
  const accountBaseUrl = (req) => {
    const configured = String(process.env.HUSH_PUBLIC_BASE_URL || '').trim().replace(/\/+$/g, '');
    if (/^https?:\/\/[^\s"'<>]+$/i.test(configured)) return configured;
    const host = String(req.get('host') || '').replace(/[\s"'<>]/g, '');
    return host ? `${req.protocol}://${host}` : '';
  };
  const bearerToken = (req) => {
    const header = String(req.get('Authorization') || '');
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : '';
  };
  const requireAccount = async (req, res, next) => {
    try {
      const session = await accounts.validateSession(bearerToken(req), {
        deviceId: req.get('X-Hush-Device') || req.query?.deviceId || ''
      });
      if (!session) return res.status(401).json({ error: 'account-session-required' });
      req.accountSession = session;
      req.account = session.account;
      return next();
    } catch (error) { return next(error); }
  };
  const accountRouteError = (res, error) => {
    const code = error?.code || 'account-failed';
    const status = {
      'invalid-email': 400, 'weak-password': 400, 'invalid-device-key': 400, 'invalid-token': 400,
      'invalid-device-id': 400,
      'email-in-use': 409, 'invalid-credentials': 401, 'email-not-confirmed': 403,
      'device-not-found': 404, 'account-not-found': 404, 'auth-upstream': 502, 'auth-rate-limited': 429,
      'device-key-conflict': 409, 'device-signing-key-required': 409, 'device-revoked': 403,
      'invalid-device-proof': 401
    }[code] || 400;
    metrics.recordError(code);
    return res.status(status).json({ error: code });
  };

  // Signed device proofs (v15.26): deviceId-keyed write routes (Store,
  // profile picture) historically trusted the bare deviceId in the URL.
  // Once a device enrolls a signing key, those routes additionally
  // require either a short-lived proof token (X-Hush-Device-Proof,
  // minted by POST /api/device-proofs/verify) or a valid account
  // session bound to the same device. Devices that never enroll keep
  // the legacy path, so adoption is incremental and never a lockout.
  const requireDeviceProofIfRegistered = async (req, res, next) => {
    try {
      const deviceId = cleanAccountDeviceId(
        req.params?.deviceId || req.params?.id || req.body?.deviceId || req.query?.deviceId || ''
      );
      if (!deviceId || typeof accounts.deviceRequiresProof !== 'function' || !accounts.deviceRequiresProof(deviceId)) {
        return next();
      }
      const proofToken = req.get('X-Hush-Device-Proof') || req.body?.deviceProof || '';
      if (typeof accounts.validateDeviceProof === 'function'
        && accounts.validateDeviceProof(proofToken, { deviceId })) {
        return next();
      }
      const token = bearerToken(req);
      if (token && typeof accounts.validateSession === 'function') {
        const session = await accounts.validateSession(token, { deviceId });
        if (session?.sessionDeviceId === deviceId) return next();
      }
      return res.status(403).json({ error: 'device-proof-required' });
    } catch (error) {
      return next(error);
    }
  };

  app.post('/api/accounts/register', accountAuthLimit, async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await accounts.register({
        email: body.email, password: body.password, deviceId: body.deviceId,
        fingerprint: body.fingerprint, publicKey: body.publicKey, signingPublicKey: body.signingPublicKey,
        deviceLabel: body.deviceLabel || body.label,
        baseUrl: accountBaseUrl(req)
      });
      res.status(201).json({ ok: true, token: result.token, account: result.account, device: result.device });
    } catch (error) { accountRouteError(res, error); }
  });

  app.post('/api/accounts/login', accountAuthLimit, async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await accounts.login({
        email: body.email, password: body.password, deviceId: body.deviceId,
        fingerprint: body.fingerprint, publicKey: body.publicKey, signingPublicKey: body.signingPublicKey,
        deviceLabel: body.deviceLabel || body.label
      });
      res.json({ ok: true, token: result.token, account: result.account, device: result.device });
    } catch (error) { accountRouteError(res, error); }
  });

  // v15.14: email verification + password reset (Resend). `forgot` and
  // `resend-verification` answer identically for every email address —
  // the API must never reveal whether an account exists.
  app.get('/api/accounts/config', accountReadLimit, (req, res) => {
    res.json({
      ok: true,
      backend: accounts.backend || 'local',
      persistence: accounts.persistence || 'local',
      emailConfigured: Boolean(accounts.emailConfigured)
    });
  });

  app.post('/api/accounts/forgot', accountMailLimit, async (req, res, next) => {
    try {
      await accounts.requestPasswordReset(req.body?.email, { baseUrl: accountBaseUrl(req) });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/accounts/resend-verification', accountMailLimit, async (req, res, next) => {
    try {
      await accounts.requestVerification(req.body?.email, { baseUrl: accountBaseUrl(req) });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.post('/api/accounts/verify', accountResetLimit, async (req, res, next) => {
    try {
      const result = await accounts.verifyEmail({ token: req.body?.token });
      res.json({ ok: true, account: result.account });
    } catch (error) { accountRouteError(res, error); }
  });

  app.post('/api/accounts/reset', accountResetLimit, async (req, res, next) => {
    try {
      await accounts.resetPassword({ token: req.body?.token, password: req.body?.password });
      res.json({ ok: true });
    } catch (error) { accountRouteError(res, error); }
  });

  app.post('/api/accounts/logout', accountWriteLimit, async (req, res, next) => {
    try {
      await accounts.logout(bearerToken(req));
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  app.get('/api/accounts/me', requireAccount, (req, res) => {
    res.json({ ok: true, account: req.account, device: req.accountSession.device });
  });

  app.get('/api/accounts/devices', accountReadLimit, requireAccount, async (req, res, next) => {
    try {
      const devices = await accounts.listDevices(req.account.id);
      res.json({ ok: true, devices });
    } catch (error) { next(error); }
  });

  app.delete('/api/accounts/devices/:deviceId', accountWriteLimit, requireAccount, async (req, res, next) => {
    try {
      const revoked = await accounts.revokeDevice(req.account.id, req.params.deviceId);
      // Destroy every wrapped room key addressed to the dead device.
      if (revoked?.fingerprint) roomKeys.clearForFingerprints([revoked.fingerprint]);
      res.json({ ok: true, device: revoked });
    } catch (error) { accountRouteError(res, error); }
  });

  app.post('/api/accounts/rotate-keys', accountWriteLimit, requireAccount, async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await accounts.rotateAccountKeys(req.account.id, {
        exceptToken: bearerToken(req),
        revokeOtherDevices: body.revokeOtherDevices !== false
      });
      if (result.fingerprints?.length) roomKeys.clearForFingerprints(result.fingerprints);
      res.json({ ok: true, keyEpoch: result.keyEpoch });
    } catch (error) { accountRouteError(res, error); }
  });

  // Device public keys: guests may register too (no account needed), so
  // room-key wrapping works before sign-up. Public keys are public.
  // v15.26: with a valid account bearer token the same call links the
  // keys (incl. the signing key) to that account instead of taking the
  // unauthenticated guest path — that is how an already-signed-in
  // device enrolls its signing key without a fresh password sign-in.
  app.post('/api/device-keys', accountWriteLimit, async (req, res, next) => {
    try {
      const body = req.body || {};
      const token = bearerToken(req);
      let device = null;
      if (token && typeof accounts.validateSession === 'function'
        && typeof accounts.registerAccountDeviceKey === 'function') {
        const session = await accounts.validateSession(token, { deviceId: body.deviceId });
        if (session?.account) {
          device = await accounts.registerAccountDeviceKey({
            accountId: session.account.id,
            deviceId: body.deviceId, fingerprint: body.fingerprint,
            publicKey: body.publicKey, signingPublicKey: body.signingPublicKey,
            label: body.label || body.deviceLabel
          });
        }
      }
      if (!device) {
        device = await accounts.registerGuestDeviceKey({
          deviceId: body.deviceId, fingerprint: body.fingerprint,
          publicKey: body.publicKey, signingPublicKey: body.signingPublicKey,
          label: body.label || body.deviceLabel
        });
      }
      res.status(201).json({ ok: true, device });
    } catch (error) { accountRouteError(res, error); }
  });

  // Signed device proofs (v15.26): challenge → client signs the
  // canonical message with its non-exportable ECDSA key → verify
  // mints a 10-minute proof token bound to the deviceId. Neither the
  // nonce nor the proof token is ever stored raw server-side.
  const deviceProofLimit = rateLimiter({ windowMs: 60_000, max: 60 });
  app.post('/api/device-proofs/challenge', deviceProofLimit, async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await accounts.createDeviceProofChallenge({
        deviceId: body.deviceId, purpose: body.purpose
      });
      res.json({ ok: true, ...result });
    } catch (error) { accountRouteError(res, error); }
  });

  app.post('/api/device-proofs/verify', deviceProofLimit, async (req, res, next) => {
    try {
      const body = req.body || {};
      const result = await accounts.verifyDeviceProof({
        deviceId: body.deviceId, nonce: body.nonce, signature: body.signature
      });
      res.json({ ok: true, ...result });
    } catch (error) { accountRouteError(res, error); }
  });

  app.get('/api/device-keys/:fingerprint', accountReadLimit, async (req, res, next) => {
    try {
      const entry = await accounts.getDeviceKey(req.params.fingerprint);
      if (!entry) return res.status(404).json({ error: 'device-key-not-found' });
      return res.json({ ok: true, deviceKey: entry });
    } catch (error) { return next(error); }
  });

  // Room-key epochs: only opaque wrapped blobs ever transit the server.
  const roomKeyReadLimit = rateLimiter({ windowMs: 60_000, max: 180 });
  const roomKeyWriteLimit = rateLimiter({ windowMs: 60_000, max: 120 });
  app.get('/api/room-keys/:scopeId', roomKeyReadLimit, (req, res) => {
    const scopeId = cleanKeyScopeId(decodeURIComponent(req.params.scopeId));
    if (!scopeId) return res.status(400).json({ error: 'invalid-key-scope' });
    return res.json({ ok: true, ...roomKeys.getScope(scopeId) });
  });
  app.post('/api/room-keys/:scopeId/wrapped', roomKeyWriteLimit, (req, res) => {
    try {
      const scopeId = cleanKeyScopeId(decodeURIComponent(req.params.scopeId));
      const body = req.body || {};
      const result = roomKeys.putWrapped(scopeId, {
        epoch: body.epoch, forFingerprint: body.forFingerprint,
        wrappedKey: body.wrappedKey, fromFingerprint: body.fromFingerprint
      });
      metrics.record('roomkey.wrapped', {});
      return res.status(201).json({ ok: true, ...result });
    } catch (error) {
      const code = error?.code || 'invalid-wrapped-key';
      const status = code === 'stale-epoch' ? 409 : 400;
      metrics.recordError(code);
      return res.status(status).json({ error: code, epoch: roomKeys.getScope(decodeURIComponent(req.params.scopeId)).epoch });
    }
  });
  app.get('/api/room-keys/:scopeId/wrapped/:fingerprint', roomKeyReadLimit, (req, res) => {
    const scopeId = cleanKeyScopeId(decodeURIComponent(req.params.scopeId));
    const fingerprint = cleanKeyFingerprint(decodeURIComponent(req.params.fingerprint));
    if (!scopeId || !fingerprint) return res.status(400).json({ error: 'invalid-key-scope' });
    const found = roomKeys.getWrapped(scopeId, fingerprint, req.query.epoch);
    if (!found) return res.status(404).json({ error: 'wrapped-key-not-found', epoch: roomKeys.getScope(scopeId).epoch });
    return res.json({ ok: true, ...found });
  });
  app.post('/api/room-keys/:scopeId/rotate', roomKeyWriteLimit, (req, res) => {
    try {
      const scopeId = cleanKeyScopeId(decodeURIComponent(req.params.scopeId));
      const body = req.body || {};
      const result = roomKeys.rotate(scopeId, { memberFingerprint: body.memberFingerprint || '' });
      metrics.record('roomkey.rotated', { code: body.reason === 'member-left' ? 'member-left' : 'manual' });
      return res.json({ ok: true, ...result });
    } catch (error) {
      metrics.recordError(error?.code || 'invalid-key-scope');
      return res.status(400).json({ error: error?.code || 'invalid-key-scope' });
    }
  });

  /* -------- Giphy v1.0 (server-only API key, never in browser code) -------- */
  // The browser only ever sees /api/gif/* + media.giphy.com URLs.
  // Rate limits protect the key quota; validation happens in src/giphy.js.
  const gifSearchLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  const gifReadLimit = rateLimiter({ windowMs: 60_000, max: 60 });
  app.get('/api/gif/status', gifReadLimit, (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ ok: true, configured: isGiphyConfigured() });
  });
  app.get('/api/gif/search', gifSearchLimit, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=30');
      res.json(await searchGifs({
        q: req.query.q, limit: req.query.limit, offset: req.query.offset,
        rating: req.query.rating, lang: req.query.lang
      }));
    } catch (error) { next(error); }
  });
  app.get('/api/gif/trending', gifReadLimit, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=30');
      res.json(await trendingGifs({ limit: req.query.limit, offset: req.query.offset, rating: req.query.rating }));
    } catch (error) { next(error); }
  });
  app.get('/api/gif/random', gifReadLimit, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await randomGif({ tag: req.query.tag }));
    } catch (error) { next(error); }
  });
  app.get('/api/gif/:id', gifReadLimit, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(await getGifById(req.params.id));
    } catch (error) { next(error); }
  });

  app.get('/api/changelog', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      const raw = await readJsonCached(path.join(publicDir, 'changelog.json'));
      res.type('application/json').send(raw);
    } catch {
      res.json({ version: '1.0.0', entries: [] });
    }
  });

  // Dedicated libraries log (mic + PING OP), bilingual via the JSON itself.
  app.get('/api/libraries-changelog', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      const raw = await readJsonCached(path.join(publicDir, 'libraries-changelog.json'));
      res.type('application/json').send(raw);
    } catch {
      res.json({ version: 'libraries-1.0.0', entries: [] });
    }
  });

  /* -------- Feedback board: bug reports + feature suggestions -------- */
  // Server-backed so every visitor sees the same votes and the same ✓.
  // User text is sanitized on the way in and rendered with textContent in
  // the browser; it is never interpreted as HTML here.
  const feedbackBody = (req) =>
    (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
  const feedbackCreateLimit = rateLimiter({ windowMs: 10 * 60_000, max: 12 });
  const feedbackVoteLimit = rateLimiter({ windowMs: 60_000, max: 90 });
  const feedbackAdminLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  // v15.24 review: the public list was the only feedback route without a
  // limiter; it rebuilds projections on every call.
  const feedbackReadLimit = rateLimiter({ windowMs: 60_000, max: 180 });

  app.get('/api/feedback', feedbackReadLimit, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      ...feedback.list({ voterId: cleanVoterId(req.query?.voterId) })
    });
  });

  app.post('/api/feedback/suggestions', feedbackCreateLimit, async (req, res, next) => {
    try {
      const result = await feedback.createSuggestion(feedbackBody(req));
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.status(201).json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  app.post('/api/feedback/reports', feedbackCreateLimit, async (req, res, next) => {
    try {
      const result = await feedback.createReport(feedbackBody(req));
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.status(201).json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  app.post('/api/feedback/vote', feedbackVoteLimit, async (req, res, next) => {
    try {
      const result = await feedback.vote(feedbackBody(req));
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  // Admin actions are disabled unless HUSH_FEEDBACK_ADMIN_TOKEN is set.
  app.post('/api/feedback/admin', feedbackAdminLimit, async (req, res, next) => {
    try {
      const body = feedbackBody(req);
      const token = req.get('X-Feedback-Token') || body.token || '';
      // v15.24 review: build a FRESH object — spreading the client body
      // forwarded a client-supplied `trusted: true`, which made
      // FeedbackStore.admin() skip the token check entirely (full admin
      // bypass). Only allowlisted fields cross this boundary.
      const result = await feedback.admin({
        token,
        action: String(body.action || ''),
        id: String(body.id || ''),
        textEn: typeof body.textEn === 'string' ? body.textEn : '',
        textAr: typeof body.textAr === 'string' ? body.textAr : ''
      });
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.json({ ok: true, ...result });
    } catch (error) { next(error); }
  });

  app.get('/api/sounds', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({ sounds: UI_SOUND_IDS });
  });

  app.get('/api/soundboard', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.json({ sounds: SOUNDBOARD_IDS, emojis: CUSTOM_EMOJI_IDS, version: 'forge-v13' });
  });

  // Anonymized counters only (event names + error codes). No content,
  // no identities, no IPs — safe to expose for uptime monitors.
  app.get('/api/health/metrics', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, version: HUSH_VERSION, metrics: metrics.snapshot(), roomKeys: roomKeys.stats(), turn: describeTurn() });
  });

  // Running-version probe (v15.18): the web client compares this against
  // the latest GitHub release to offer an update. Public and cheap.
  app.get('/api/version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // v15.23 review: no `node` field — the exact runtime version is
    // fingerprinting surface the update probe does not need.
    res.json({ ok: true, name: 'hush', version: HUSH_VERSION, channel: 'stable' });
  });

  // Discord Activity (embedded app) support. Disabled unless DISCORD_CLIENT_ID
  // is set. DISCORD_CLIENT_SECRET is server-only and never returned to clients.
  const discordConfig = () => ({
    clientId: String(process.env.DISCORD_CLIENT_ID || '').trim(),
    clientSecret: String(process.env.DISCORD_CLIENT_SECRET || '').trim()
  });

  app.get('/api/discord/config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { clientId } = discordConfig();
    res.json({ ok: true, enabled: Boolean(clientId), clientId: clientId || null });
  });

  const discordTokenLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  app.post('/api/discord/activity/token', discordTokenLimit, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { clientId, clientSecret } = discordConfig();
    if (!clientId || !clientSecret) {
      return res.status(503).json({ ok: false, error: 'discord-not-configured' });
    }
    const code = String(req.body?.code ?? '');
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) {
      return res.status(400).json({ ok: false, error: 'invalid-discord-code' });
    }
    try {
      const upstream = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code
        }),
        signal: AbortSignal.timeout(10_000)
      });
      if (!upstream.ok) {
        log.warn?.(`Discord token exchange failed with status ${upstream.status}`);
        return res.status(502).json({ ok: false, error: 'discord-token-exchange-failed' });
      }
      const payload = await upstream.json();
      const accessToken = typeof payload?.access_token === 'string' ? payload.access_token : '';
      if (!accessToken) return res.status(502).json({ ok: false, error: 'discord-token-exchange-failed' });
      // Only the short-lived access token is needed by DiscordSDK.authenticate;
      // refresh tokens and client secrets stay on the server.
      return res.json({ ok: true, access_token: accessToken });
    } catch (error) {
      log.warn?.(`Discord token exchange error: ${error.message}`);
      return res.status(502).json({ ok: false, error: 'discord-token-exchange-failed' });
    }
  });

  // Map a Discord channel/instance to a deterministic, server-created Hush room
  // so every member launching the Activity in the same channel lands together.
  const discordRoomLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  app.post('/api/discord/room', discordRoomLimit, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const { clientId } = discordConfig();
      if (!clientId) return res.status(503).json({ ok: false, error: 'discord-not-configured' });
      const channelId = String(req.body?.channelId ?? '').trim();
      const instanceId = String(req.body?.instanceId ?? '').trim();
      if (!/^[A-Za-z0-9_-]{0,64}$/.test(channelId) || !/^[A-Za-z0-9_-]{0,64}$/.test(instanceId)
        || (!channelId && !instanceId)) {
        return res.status(400).json({ ok: false, error: 'invalid-discord-context' });
      }
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const digest = createHash('sha256')
        .update(`hush-discord-room:v1:${channelId || instanceId}`)
        .digest();
      let code = '';
      for (let i = 0; i < 6; i += 1) code += alphabet[digest[i] % alphabet.length];
      const room = await rooms.getOrCreate(code);
      const name = String(req.body?.name ?? '').trim();
      if (name && !room.name) await rooms.setRoomName(room, name.slice(0, 40));
      return res.json({ ok: true, code, formatted: formatCode(code), url: `/r/${code}?discord=1` });
    } catch (error) {
      return next(error);
    }
  });

  // Live Steam player counts for the "Playing now" chips (v15.20). Needs a
  // free STEAM_API_KEY on the host; without one it reports available:false
  // and clients hide the counter (artwork still works, no key required).
  const steamPlayersLimit = rateLimiter({ windowMs: 60_000, max: 120 });
  const steamPlayerCache = new Map();
  app.get('/api/steam/players', steamPlayersLimit, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const appids = parseSteamAppIds(req.query.appid ?? '');
    if (!appids.length) return res.status(400).json({ ok: false, error: 'invalid-appid' });
    const { available, players } = await fetchSteamPlayerCounts(appids, {
      apiKey: process.env.STEAM_API_KEY || '',
      cache: steamPlayerCache
    });
    res.json({ ok: true, available, players });
  });

  app.get('/api/health', async (req, res, next) => {
    try {
      res.json({
        ok: true,
        version: HUSH_VERSION,
        rooms: await rooms.currentRoomCount(),
        uptime: Math.round(process.uptime()),
        // PING OP aggregate (server-side echo picture) for ops dashboards.
        ping: pingOpServer.getStats(),
        guard: hushGuard.stats(),
        audit: audit.stats(),
        voice: voiceLifecycle,
        sfu: realtime.sfu ? realtime.sfu.stats() : { enabled: false, workers: 0, rooms: 0, peers: 0, producers: 0, consumers: 0 }
      });
    } catch (error) {
      next(error);
    }
  });

  // Profile store for avatar pictures.
  const profileLimit = rateLimiter({ windowMs: 60_000, max: 20 });
  app.get('/api/profiles/:id', profileLimit, async (req, res, next) => {
    try {
      const profile = await ProfileManager.get(req.params.id, uploadsDir);
      if (!profile) return res.status(404).json({ error: 'profile-not-found' });
      res.json(profile);
    } catch (error) {
      next(error);
    }
  });

  const profileUploadLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  const profileUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024, files: 1 }
  }).single('file');
  app.post('/api/profiles/:id/picture', profileUploadLimit, requireDeviceProofIfRegistered, profileUpload, async (req, res, next) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'missing-file' });
      const guardFailure = hushGuardHttpFailure(await hushGuard.inspectBuffer(req.file.buffer, { route: 'profile-picture' }));
      if (guardFailure) return res.status(guardFailure.status).json({ error: guardFailure.error });
      const id = String(req.params.id || '');
      const detected = await fileTypeFromBuffer(req.file.buffer);
      const allowed = new Map([
        ['png', '.png'], ['jpeg', '.jpg'], ['webp', '.webp'], ['gif', '.gif']
      ]);
      const extension = detected && allowed.get(detected.ext);
      if (!extension) return res.status(415).json({ error: 'unsupported-file-type' });
      const pictureUrl = await ProfileManager.uploadPicture(id, req.file.buffer, extension, uploadsDir);
      res.status(201).json({ id, pictureUrl });
    } catch (error) {
      if (error?.message === 'invalid-profile-picture') {
        return res.status(400).json({ error: 'invalid-profile-id' });
      }
      next(error);
    }
  });

  // Hush Store (v15.8): the catalog is free for everyone; claims and the
  // public profile name are per-device and survive restarts in Supabase
  // (or the local fallback file). These routes must stay ahead of the
  // generic /api/store/:deviceId handler so /catalog is not read as an id.
  const storeReadLimit = rateLimiter({ windowMs: 60_000, max: 180 });
  const storeWriteLimit = rateLimiter({ windowMs: 60_000, max: 60 });
  const storeFailure = (error, res, next) => {
    const statusByCode = {
      'invalid-device': 400,
      'invalid-item': 404,
      'invalid-type': 400,
      'not-owned': 403,
      'invalid-price': 400,
      'invalid-payload': 400,
      'invalid-achievement': 400,
      'insufficient-coins': 402,
      'item-exists': 409,
      'ad-limit': 429,
      'not-purchased': 400,
      'not-designer': 403,
      'badge-sold': 409,
      'not-badge': 400
    };
    const status = statusByCode[error?.code];
    if (status) return res.status(status).json({ error: error.code });
    return next(error);
  };
  const withProfilePicture = async (profile) => {
    if (!profile) return profile;
    const picture = await ProfileManager.get(profile.deviceId, uploadsDir).catch(() => null);
    return {
      ...profile,
      pictureUrl: picture?.pictureUrl || '',
      badges: ownerBadgesFor({ name: profile.displayName, deviceId: profile.deviceId })
    };
  };

  app.get('/api/store/catalog', storeReadLimit, async (req, res, next) => {
    try {
      const items = await store.getCatalog();
      // v15.9: credit each designer design with its designer's public name.
      // v15.23 review: fetch all designer names in parallel (the old
      // serial loop made catalog latency grow with the designer count).
      const designerIds = [...new Set(items.map((item) => item?.designerDeviceId || '').filter(Boolean))];
      const nameEntries = await Promise.all(designerIds.map(async (designerId) => {
        try {
          const designer = await store.getUser(designerId);
          return [designerId, String(designer?.displayName || '')];
        } catch {
          return [designerId, ''];
        }
      }));
      const names = new Map(nameEntries);
      const enriched = items.map((item) => ({
        ...item,
        designerName: item?.designerDeviceId ? (names.get(item.designerDeviceId) || '') : ''
      }));
      res.json({ ok: true, free: true, backend: store.backend || 'custom', items: enriched });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/store/:deviceId', storeReadLimit, async (req, res, next) => {
    try {
      const profile = await withProfilePicture(await store.getUser(req.params.deviceId));
      res.json({ ok: true, profile });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/claim', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const itemId = req.body?.itemId ?? req.body?.item_id ?? '';
      const profile = await withProfilePicture(await store.claim(req.params.deviceId, itemId));
      const wallet = await store.getWallet(req.params.deviceId).catch(() => null);
      res.status(201).json({ ok: true, profile, wallet });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/equip', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const profile = await withProfilePicture(await store.equip(req.params.deviceId, {
        itemId: req.body?.itemId ?? req.body?.item_id ?? '',
        type: req.body?.type ?? ''
      }));
      res.json({ ok: true, profile });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/profile', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const displayName = req.body?.displayName ?? req.body?.name ?? '';
      const profile = await withProfilePicture(await store.setDisplayName(req.params.deviceId, displayName));
      res.json({ ok: true, profile });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  // Hush Coins + Designer (v15.9): publish a design (free or coin-priced),
  // read the wallet, claim a once/twice-daily ad coin, and grant one-off
  // achievement coins. Purchases ride the claim endpoint above.
  app.post('/api/store/:deviceId/publish', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const published = await store.publish(req.params.deviceId, req.body || {});
      const profile = await withProfilePicture(published.profile);
      res.status(201).json({ ok: true, item: published.item, profile, wallet: published.wallet });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.get('/api/store/:deviceId/coins/wallet', storeReadLimit, async (req, res, next) => {
    try {
      const wallet = await store.getWallet(req.params.deviceId);
      res.json({ ok: true, wallet });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/coins/ad', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const wallet = await store.claimAdReward(req.params.deviceId);
      res.status(201).json({ ok: true, wallet });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/coins/achievement', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const result = await store.grantAchievement(req.params.deviceId, req.body?.key ?? req.body?.achievement ?? '');
      res.json({ ok: true, ...result });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  // v15.10: coin transaction history, purchase refunds, and the
  // designer's sales dashboard + published-design editing.
  app.get('/api/store/:deviceId/coins/history', storeReadLimit, async (req, res, next) => {
    try {
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 50)));
      const events = await store.getCoinHistory(req.params.deviceId, limit);
      res.json({ ok: true, events });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/refund', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const itemId = req.body?.itemId ?? req.body?.item_id ?? '';
      const result = await store.refund(req.params.deviceId, itemId);
      const profile = await withProfilePicture(result.profile);
      res.json({ ok: true, profile, wallet: result.wallet, refundedCoins: result.refundedCoins, commissionClawed: result.commissionClawed });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  // v15.21: sell a badge back to the store exactly once (50% of the price
  // paid); the same badge can never be claimed by this device again.
  app.post('/api/store/:deviceId/badge/sell', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const itemId = req.body?.itemId ?? req.body?.item_id ?? '';
      const result = await store.sellBadge(req.params.deviceId, itemId);
      const profile = await withProfilePicture(result.profile);
      res.json({ ok: true, profile, wallet: result.wallet, soldCoins: result.soldCoins, paidCoins: result.paidCoins });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.get('/api/store/:deviceId/designer/stats', storeReadLimit, async (req, res, next) => {
    try {
      const stats = await store.getDesignerStats(req.params.deviceId);
      res.json({ ok: true, stats });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  app.post('/api/store/:deviceId/designer/update', storeWriteLimit, requireDeviceProofIfRegistered, async (req, res, next) => {
    try {
      const itemId = req.body?.itemId ?? req.body?.item_id ?? req.body?.id ?? '';
      const updated = await store.updateDesignerItem(req.params.deviceId, itemId, req.body || {});
      const profile = await withProfilePicture(updated.profile);
      res.json({ ok: true, item: updated.item, profile, wallet: updated.wallet });
    } catch (error) {
      storeFailure(error, res, next);
    }
  });

  const createRoomLimit = rateLimiter({ windowMs: 60_000, max: 12 });
  app.post('/api/rooms', adminMaintenanceGuard, createRoomLimit, async (req, res, next) => {
    try {
      // Optional room title (plain string) + optional password. The password
      // is hashed (scrypt) before anything is written — the plaintext only
      // exists in this request scope and is dropped immediately.
      const name = String(req.body?.name ?? '').slice(0, 120);
      const password = req.body?.password === undefined || req.body?.password === null
        ? ''
        : String(req.body?.password ?? '');
      if (password.length > MAX_ROOM_PASSWORD_LENGTH) {
        return res.status(400).json({ error: 'invalid-room-password' });
      }
      const cleanedPassword = password.trim();
      if (cleanedPassword && (cleanedPassword.length < MIN_ROOM_PASSWORD_LENGTH || cleanedPassword.length > MAX_ROOM_PASSWORD_LENGTH)) {
        return res.status(400).json({ error: 'invalid-room-password' });
      }
      const code = await rooms.generateUniqueCode();
      const room = await rooms.getOrCreate(code);
      if (name) await rooms.setRoomName(room, name);
      if (cleanedPassword) await rooms.setPassword(room, cleanedPassword);
      res.status(201).json({
        code,
        formatted: formatCode(code),
        url: `/r/${code}`,
        name: room.name,
        hasPassword: rooms.hasPassword(room)
      });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/rooms/:code', async (req, res, next) => {
    try {
      const code = normalizeCode(req.params.code);
      if (!isValidCode(code)) return res.status(400).json({ error: 'invalid-code' });
      const exists = await rooms.codeExists(code);
      if (!exists) return res.json({ code, formatted: formatCode(code), exists: false });
      // Only reveal that a password is needed — never the hash, never the name
      // beyond what the join screen already shows once you are inside.
      const room = await rooms.getOrCreate(code);
      res.json({
        code,
        formatted: formatCode(code),
        exists: true,
        name: room.name ?? '',
        adminClosed: room.adminClosed === true,
        passwordRequired: rooms.hasPassword(room)
      });
    } catch (error) {
      next(error);
    }
  });

  /* -------- Servers: SEPARATE system from rooms (own chat + voice) -------- */
  const serverLimit = rateLimiter({ windowMs: 60_000, max: 20 });

  app.get('/api/servers', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // A4/C4: unauthenticated enumeration is restricted — only the viewer's
    // own member servers are listed. Without identity: redacted previews.
    const viewer = reqDeviceId(req, req.query?.deviceId, null) || cleanDeviceId(req.query?.deviceId);
    const list = viewer ? servers.listFor(viewer) : [];
    // Back-compat for diagnostics/tests: callers with no identity get the
    // redacted public summaries of nothing (no scraping surface). Old
    // public list behaviour is intentionally removed for privacy.
    res.json({ servers: list.map((s) => servers.publicSummary(s, viewer || null)) });
  });

  app.post('/api/servers', adminMaintenanceGuard, serverLimit, async (req, res, next) => {
    try {
      const name = cleanServerName(req.body?.name);
      const ownerDeviceId = cleanDeviceId(req.body?.ownerDeviceId);
      if (!name || !ownerDeviceId) return res.status(400).json({ error: 'invalid-server' });
      const server = await servers.create({
        name,
        ownerName: String(req.body?.ownerName || 'Guest').slice(0, 32),
        ownerDeviceId,
        iconEmojiId: cleanEmojiId(req.body?.iconEmojiId),
        description: String(req.body?.description || '').slice(0, 140),
        e2ee: req.body?.e2ee && typeof req.body.e2ee === 'object'
          ? { enabled: req.body.e2ee.enabled === true, kid: req.body.e2ee.kid }
          : undefined
      });
      if (!server) return res.status(409).json({ error: 'server-limit' });
      const sessionToken = sessions.issue(ownerDeviceId, server.id);
      res.status(201).json({ server: servers.publicSummary(server, ownerDeviceId), sessionToken });
    } catch (error) { next(error); }
  });

  app.get('/api/servers/:id', (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const viewer = reqDeviceId(req, req.query?.deviceId, server.id) || cleanDeviceId(req.query?.deviceId);
    // Non-members get only a redacted preview (name/counts, no members).
    res.json({ server: servers.publicSummary(server, viewer || null) });
  });

  app.post('/api/servers/:id/join', serverLimit, async (req, res) => {
    const deviceId = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const server = await servers.join(req.params.id, {
      deviceId: req.body?.deviceId, name: req.body?.name, inviteCode: req.body?.inviteCode
    });
    if (!server) {
      const existing = servers.get(req.params.id);
      if (!existing) return res.status(404).json({ error: 'server-not-found' });
      if (deviceId && servers.isBanned(existing, deviceId)) return res.status(403).json({ error: 'banned' });
      return res.status(403).json({ error: 'invite-required' });
    }
    // A1: issue a session token for subsequent privileged calls in this server.
    const joinDevice = cleanDeviceId(req.body?.deviceId) || deviceId;
    const sessionToken = joinDevice ? sessions.issue(joinDevice, server.id) : '';
    res.json({ server: servers.publicSummary(server, joinDevice || null), sessionToken });
  });

  const inviteLimit = rateLimiter({ windowMs: 60_000, max: 20 });
  app.get('/api/servers/invite/:code', inviteLimit, (req, res) => {
    const server = servers.findByInvite(req.params.code);
    if (!server) return res.status(404).json({ error: 'invite-not-found' });
    // The caller proved the invite code. Return a preview without leaking
    // ownerDeviceId/members, but keep the code echoed for the invite UI.
    const preview = servers.publicSummary(server, null);
    res.json({ server: { ...preview, inviteCode: server.inviteCode } });
  });

  const leaveLimit = rateLimiter({ windowMs: 60_000, max: 20 });
  app.post('/api/servers/:id/leave', leaveLimit, requireServerSession, async (req, res) => {
    // A7/H2: leave must evict live sockets, not just mutate the DB.
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const ok = await servers.leave(req.params.id, actor || req.body?.deviceId);
    if (!ok) return res.status(400).json({ error: 'leave-failed' });
    sessions.revokeAllForDevice(actor || req.body?.deviceId, req.params.id);
    for (const [, sock] of io.sockets.sockets) {
      if (sock.data.serverId === req.params.id && sock.data.serverDeviceId === (actor || req.body?.deviceId)) {
        try { sock.emit('server:kicked', { by: '' }); } catch { /* ignore */ }
        try { sock.leave(`server:${req.params.id}`); } catch { /* ignore */ }
        try { sock.disconnect(true); } catch { /* ignore */ }
      }
    }
    res.json({ ok: true });
  });

  app.post('/api/servers/:id/regenerate-invite', serverLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const server = await servers.regenerateInvite(req.params.id, actor || req.body?.deviceId);
    if (!server) return res.status(403).json({ error: 'not-admin' });
    res.json({ server: servers.publicSummary(server, actor || req.body?.deviceId) });
  });

  app.post('/api/servers/:id/e2ee', serverLimit, requireServerSession, async (req, res) => {
    // The browser generated the AES key locally. Only `kid` (a public
    // fingerprint) reaches the server — never key material.
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const updated = await servers.setE2ee(req.params.id, actor || req.body?.deviceId, {
      enabled: req.body?.enabled,
      kid: req.body?.kid
    });
    if (!updated) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      return res.status(400).json({ error: 'invalid-e2ee' });
    }
    io.to(`server:${req.params.id}`).emit('server:e2ee:enabled', {
      enabled: Boolean(updated.e2ee?.enabled),
      kid: updated.e2ee?.kid || ''
    });
    res.json({ server: servers.publicSummary(updated, actor || req.body?.deviceId) });
  });

  app.patch('/api/servers/:id', serverLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const updated = await servers.updateSettings(req.params.id, actor || req.body?.deviceId, {
      name: req.body?.name, description: req.body?.description, iconEmojiId: req.body?.iconEmojiId,
      iconUrl: req.body?.iconUrl
    });
    if (!updated) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      return res.status(403).json({ error: 'not-admin' });
    }
    io.to(`server:${req.params.id}`).emit('server:channels:updated', { server: servers.broadcastSummary(updated) });
    res.json({ server: servers.publicSummary(updated, actor || req.body?.deviceId) });
  });

  app.post('/api/servers/:id/transfer', serverLimit, requireServerSession, async (req, res) => {
    // N1/A16: ownership transfer for orphaned servers.
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const updated = await servers.transferOwnership(req.params.id, actor || req.body?.deviceId, req.body?.toDeviceId);
    if (!updated) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      return res.status(403).json({ error: 'not-admin' });
    }
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(updated) });
    res.json({ server: servers.publicSummary(updated, actor || req.body?.deviceId) });
  });

  app.post('/api/servers/:id/kick', serverLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const targetDeviceId = cleanDeviceId(req.body?.targetDeviceId);
    const ok = await servers.kick(req.params.id, actor || req.body?.deviceId, targetDeviceId);
    if (!ok) return res.status(403).json({ error: 'not-admin' });
    sessions.revokeAllForDevice(targetDeviceId, req.params.id);
    const server = servers.get(req.params.id);
    // Evict the kicked device's live sockets immediately (REST path used to
    // leave them online until their next action).
    for (const [, sock] of io.sockets.sockets) {
      if (sock.data.serverId === req.params.id && sock.data.serverDeviceId === targetDeviceId) {
        try { sock.emit('server:kicked', { by: '' }); } catch { /* ignore */ }
        try { sock.disconnect(true); } catch { /* ignore */ }
      }
    }
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(server) });
    res.json({ ok: true, server: servers.publicSummary(server, actor || req.body?.deviceId) });
  });

  app.post('/api/servers/:id/ban', serverLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const targetDeviceId = cleanDeviceId(req.body?.targetDeviceId);
    const ban = await servers.ban(req.params.id, actor || req.body?.deviceId, targetDeviceId, req.body?.targetName, req.body?.minutes);
    if (!ban) return res.status(403).json({ error: 'not-admin' });
    sessions.revokeAllForDevice(targetDeviceId, req.params.id);
    const server = servers.get(req.params.id);
    for (const [, sock] of io.sockets.sockets) {
      if (sock.data.serverId === req.params.id && sock.data.serverDeviceId === targetDeviceId) {
        try { sock.emit('server:kicked', { by: '' }); } catch { /* ignore */ }
        try { sock.disconnect(true); } catch { /* ignore */ }
      }
    }
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(server) });
    res.json({ ok: true, ban, server: servers.publicSummary(server, actor || req.body?.deviceId) });
  });

  app.post('/api/servers/:id/unban', serverLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const ok = await servers.unban(req.params.id, actor || req.body?.deviceId, req.body?.targetDeviceId);
    if (!ok) return res.status(403).json({ error: 'not-admin' });
    res.json({ ok: true });
  });

  const roleAdminLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  app.post('/api/servers/:id/roles', roleAdminLimit, requireServerSession, async (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const actor = req.serverSession.deviceId;
    if (!servers.isOwner(server, actor)) return res.status(403).json({ error: 'not-admin' });
    const role = await servers.createRole(req.params.id, actor, req.body || {});
    if (!role) return res.status(400).json({ error: 'invalid-role' });
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(server) });
    res.status(201).json({ role, server: servers.publicSummary(server, actor) });
  });

  app.patch('/api/servers/:id/roles/:roleId', roleAdminLimit, requireServerSession, async (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const actor = req.serverSession.deviceId;
    if (!servers.isOwner(server, actor)) return res.status(403).json({ error: 'not-admin' });
    const role = await servers.updateRole(req.params.id, actor, req.params.roleId, req.body || {});
    if (!role) return res.status(400).json({ error: 'invalid-role' });
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(server) });
    res.json({ role, server: servers.publicSummary(server, actor) });
  });

  app.delete('/api/servers/:id/roles/:roleId', roleAdminLimit, requireServerSession, async (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const actor = req.serverSession.deviceId;
    if (!servers.isOwner(server, actor)) return res.status(403).json({ error: 'not-admin' });
    const updated = await servers.deleteRole(req.params.id, actor, req.params.roleId);
    if (!updated) return res.status(404).json({ error: 'role-not-found' });
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(updated) });
    res.json({ ok: true, server: servers.publicSummary(updated, actor) });
  });

  app.put('/api/servers/:id/members/:memberId/roles', roleAdminLimit, requireServerSession, async (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const actor = req.serverSession.deviceId;
    if (!servers.isOwner(server, actor)) return res.status(403).json({ error: 'not-admin' });
    const updated = await servers.assignMemberRoles(req.params.id, actor, req.params.memberId, req.body?.roleIds);
    if (!updated) return res.status(400).json({ error: 'invalid-role-assignment' });
    io.to(`server:${req.params.id}`).emit('server:members:updated', { server: servers.broadcastSummary(updated) });
    res.json({ ok: true, server: servers.publicSummary(updated, actor) });
  });

  const historyLimit = rateLimiter({ windowMs: 60_000, max: 60 });
  app.get('/api/servers/:id/history', historyLimit, requireServerSession, async (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const viewer = reqDeviceId(req, req.query?.deviceId, server.id) || cleanDeviceId(req.query?.deviceId);
    if (!viewer || !servers.isMember(server, viewer) || servers.isBanned(server, viewer)) return res.status(403).json({ error: 'not-member' });
    const channelId = String(req.query.channelId || '');
    if (!isValidChannelId(channelId)) return res.status(404).json({ error: 'channel-not-found' });
    const channel = server.channels.find((c) => c.id === channelId);
    if (!channel || channel.type !== 'text') return res.status(404).json({ error: 'channel-not-found' });
    const messages = await servers.loadMessages(server.id, channelId);
    res.json({ ok: true, messages: messages.map((message) => servers.publicMessage(message, viewer)) });
  });

  // Hush audit trail for one server: staff-only, sanitized, newest first.
  const auditReadLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  app.get('/api/servers/:id/audit', auditReadLimit, requireServerSession, (req, res) => {
    const server = servers.get(req.params.id);
    if (!server) return res.status(404).json({ error: 'server-not-found' });
    const actor = req.serverSession.deviceId;
    if (!servers.hasPermission(server, actor, 'manage_settings')) return res.status(403).json({ error: 'not-admin' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      serverId: server.id,
      stats: audit.stats(),
      entries: audit.list({ serverId: server.id, limit: req.query.limit })
    });
  });

  app.post('/api/servers/:id/channels', serverLimit, requireServerSession, async (req, res) => {
    const name = cleanChannelName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'invalid-channel' });
    const actor = reqDeviceId(req, req.body?.deviceId || req.body?.ownerDeviceId, req.params.id);
    const channel = await servers.addChannel(
      req.params.id,
      { name, type: cleanChannelType(req.body?.type) },
      actor || req.body?.deviceId || req.body?.ownerDeviceId
    );
    if (!channel) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      if (!servers.hasPermission(server, actor || req.body?.deviceId || req.body?.ownerDeviceId, 'manage_channels')) return res.status(403).json({ error: 'not-admin' });
      return res.status(409).json({ error: 'channel-limit' });
    }
    const updated = servers.get(req.params.id);
    io.to(`server:${req.params.id}`).emit('server:channels:updated', { server: servers.broadcastSummary(updated) });
    res.status(201).json({ channel, server: servers.publicSummary(updated, actor || req.body?.deviceId || req.body?.ownerDeviceId) });
  });

  app.patch('/api/servers/:id/channels/:channelId', serverLimit, requireServerSession, async (req, res) => {
    if (!isValidChannelId(req.params.channelId)) return res.status(404).json({ error: 'channel-not-found' });
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const channel = await servers.renameChannel(req.params.id, req.params.channelId, req.body?.name, actor || req.body?.deviceId);
    if (!channel) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      return res.status(403).json({ error: 'not-admin' });
    }
    const updated = servers.get(req.params.id);
    io.to(`server:${req.params.id}`).emit('server:channels:updated', { server: servers.broadcastSummary(updated) });
    res.json({ channel, server: servers.publicSummary(updated, actor || req.body?.deviceId) });
  });

  const channelDeleteLimit = rateLimiter({ windowMs: 60_000, max: 20 });
  app.delete('/api/servers/:id/channels/:channelId', channelDeleteLimit, requireServerSession, async (req, res) => {
    if (!isValidChannelId(req.params.channelId)) return res.status(404).json({ error: 'channel-not-found' });
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const removed = await servers.deleteChannel(req.params.id, req.params.channelId, actor || req.body?.deviceId);
    if (!removed) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      if (!servers.hasPermission(server, actor || req.body?.deviceId, 'manage_channels')) return res.status(403).json({ error: 'not-admin' });
      return res.status(400).json({ error: 'channel-not-found' });
    }
    const updated = servers.get(req.params.id);
    io.to(`server:${req.params.id}`).emit('server:channels:updated', { server: servers.broadcastSummary(updated) });
    res.json({ ok: true });
  });

  const serverDeleteLimit = rateLimiter({ windowMs: 60_000, max: 10 });
  app.delete('/api/servers/:id', serverDeleteLimit, requireServerSession, async (req, res) => {
    const actor = reqDeviceId(req, req.body?.deviceId, req.params.id);
    const removed = await servers.deleteServer(req.params.id, actor || req.body?.deviceId);
    if (!removed) {
      const server = servers.get(req.params.id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      return res.status(403).json({ error: 'not-admin' });
    }
    sessions.revokeAllForServer(req.params.id);
    // H2: evict all live sockets on delete — REST leave/delete used to leak.
    for (const [, sock] of io.sockets.sockets) {
      if (sock.data.serverId === req.params.id) {
        try { sock.leave(`server:${req.params.id}`); } catch { /* ignore */ }
        try { sock.disconnect(true); } catch { /* ignore */ }
      }
    }
    try { await rooms?.stopCleanup?.(); } catch { /* ignore — no-op for servers */ }
    io.to(`server:${req.params.id}`).emit('server:deleted', { id: req.params.id });
    res.json({ ok: true });
  });

  // Server chat uploads: uploads/server-<id>/<channelId>/ (separate from rooms).
  const serverUploadLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  const serverUpload = multer({
    storage: multer.diskStorage({
      destination(req, file, callback) {
        try {
          // channelId came from the query before multer validation:
          // only a syntactically valid id reaches the path (no traversal).
          const safeChannel = isValidChannelId(req.channelId) ? req.channelId : 'invalid-channel';
          const directory = path.join(uploadsDir, `server-${req.serverId}`, safeChannel);
          mkdirSync(directory, { recursive: true });
          callback(null, directory);
        } catch (error) { callback(error); }
      },
      filename(req, file, callback) {
        // Client-side E2EE uploads are opaque bytes. Store them as .bin so
        // no browser can be tricked into treating ciphertext as HTML/SVG.
        const extension = req.serverE2ee ? '.bin' : path.extname(file.originalname).toLowerCase();
        callback(null, `${randomUUID()}${extension}`);
      }
    }),
    limits: { fileSize: MAX_VIDEO_UPLOAD_BYTES, files: 1 },
    fileFilter(req, file, callback) {
      if (req.serverE2ee) {
        // Opaque ciphertext: type/extension checks happen on the client
        // before encryption. Size/quota/session checks still apply.
        return callback(null, true);
      }
      const extension = path.extname(file.originalname).toLowerCase();
      const dangerous = dangerousUploadName(file.originalname);
      if (dangerous) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      if (!UPLOAD_EXTENSIONS.has(extension)) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      // The declared MIME can be generic (or spoofed); verifiedUploadMime()
      // checks the actual bytes against the extension before anything is kept.
      callback(null, true);
    }
  });

  // N4/A9/H4: per-server upload quota + session. Quota prevents disk DoS.
  // Cache dir sizes briefly so every upload does not re-walk the tree.
  const UPLOAD_QUOTA_BYTES = Number(process.env.UPLOAD_QUOTA_BYTES) || 512 * 1024 * 1024;
  const quotaCache = new Map(); // dir -> { at, bytes }
  async function dirSizeBytes(dir) {
    const cached = quotaCache.get(dir);
    if (cached && Date.now() - cached.at < 5000) return cached.bytes;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      let total = 0;
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) total += await dirSizeBytes(p);
        else if (e.isFile()) { try { total += (await fs.stat(p)).size; } catch { /* ignore */ } }
      }
      quotaCache.set(dir, { at: Date.now(), bytes: total });
      return total;
    } catch { return 0; }
  }

  async function persistServerUpload(serverId, relativePath, file) {
    if (!serverStore) return;
    await serverStore.uploadFile(serverId, relativePath, file.path, file.mimetype);
    await fs.unlink(file.path);
  }

  app.post('/api/servers/:id/upload', serverUploadLimit, requireServerSession, async (req, res, next) => {
    const serverId = String(req.params.id || '');
    if (!isValidServerId(serverId)) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    const server = servers.get(serverId);
    if (!server) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    // Auth from the query (deviceId is in the query so it is available
    // BEFORE multer parses the multipart body). channelId is read AFTER
    // multer — req.body is empty before that, so reading it here always
    // failed (the "upload fails" bug).
    const deviceId = req.serverSession.deviceId;
    if (!deviceId || !servers.isMember(server, deviceId) || servers.isBanned(server, deviceId)) {
      req.resume();
      return res.status(403).json({ error: 'not-member' });
    }
    req.serverId = req.params.id;
    // Destination needs a channel dir: multer runs before we can read the
    // multipart channelId, so use the query channelId for the directory.
    req.channelId = String(req.query?.channelId || '');
    req.serverE2ee = String(req.query?.e2ee || '') === '1';
    serverUpload.single('file')(req, res, async (error) => {
      if (error) return next(error);
      const cleanup = async () => { try { if (req.file) await fs.unlink(req.file.path); } catch { /* ignore */ } };
      const channelId = String(req.query?.channelId || req.body?.channelId || '');
      const bodyChannelId = String(req.body?.channelId || '');
      // Query and body must agree (client sends both); a mismatch means the
      // file landed in a different channel directory than claimed.
      if (bodyChannelId && req.query?.channelId && bodyChannelId !== req.query.channelId) {
        await cleanup();
        return res.status(404).json({ error: 'channel-not-found' });
      }
      if (!isValidChannelId(channelId)) { await cleanup(); return res.status(404).json({ error: 'channel-not-found' }); }
      const channel = server.channels.find((c) => c.id === channelId && c.type === 'text');
      if (!channel) { await cleanup(); return res.status(404).json({ error: 'channel-not-found' }); }
      if (req.serverE2ee && !server.e2ee?.enabled) {
        await cleanup();
        return res.status(400).json({ error: 'encryption-not-enabled' });
      }
      if (server.e2ee?.enabled && !req.serverE2ee) {
        // Once a server is encrypted, plaintext uploads would leak the file
        // and its metadata to the server. Refuse them outright.
        await cleanup();
        return res.status(400).json({ error: 'encryption-required' });
      }
      if (!req.file) return res.status(400).json({ error: 'missing-file' });
      if (req.serverE2ee) {
        // Ciphertext has no sniffable type; the original name/mime are
        // encrypted inside the message attachment metadata. The client
        // enforces the per-type limit; the ciphertext itself may only be
        // as large as the largest allowed plaintext plus the GCM tag.
        if (req.file.size > MAX_VIDEO_UPLOAD_BYTES + 1024) {
          await cleanup();
          return res.status(413).json({ error: 'limit_file_size' });
        }
        req.file.mimetype = 'application/octet-stream';
      } else {
        let verifiedMime;
        try {
          verifiedMime = await verifiedUploadMime(req.file, UPLOAD_EXTENSIONS, UPLOAD_MIME_TYPES);
        } catch (error) {
          await cleanup();
          return next(error);
        }
        if (!verifiedMime) { await cleanup(); return res.status(415).json({ error: 'unsupported-file-type' }); }
        if (req.file.size > maxUploadBytesForAttachment({ mime: verifiedMime, name: req.file.originalname })) {
          await cleanup();
          return res.status(413).json({ error: 'limit_file_size' });
        }
        req.file.mimetype = verifiedMime;
      }
      // Quota: refuse if this server already exceeds its storage budget.
      let used;
      try {
        used = serverStore
          ? await serverStore.getServerFileBytes(serverId)
          : await dirSizeBytes(path.join(uploadsDir, `server-${serverId}`));
      } catch (error) {
        await cleanup();
        return next(error);
      }
      if (used + req.file.size > UPLOAD_QUOTA_BYTES) { await cleanup(); return res.status(413).json({ error: 'upload-quota-exceeded' }); }
      const guardFailure = hushGuardHttpFailure(await hushGuard.inspectFile(req.file.path, {
        route: 'server-attachment', encrypted: req.serverE2ee
      }));
      if (guardFailure) { await cleanup(); return res.status(guardFailure.status).json({ error: guardFailure.error }); }
      try {
        await persistServerUpload(serverId, `${channelId}/${req.file.filename}`, req.file);
        // v15.24 review: invalidate quota cache so back-to-back uploads
        // cannot overshoot the budget inside the 5s cache window.
        const quotaRoot = path.join(uploadsDir, `server-${serverId}`);
        for (const key of [...quotaCache.keys()]) {
          if (key === quotaRoot || key.startsWith(quotaRoot + path.sep)) quotaCache.delete(key);
        }
      } catch (error) {
        await cleanup();
        return next(error);
      }
      res.status(201).json({
        url: `/uploads/server-${req.params.id}/${channelId}/${req.file.filename}`,
        // Never echo the uploaded (possibly ciphertext) filename for E2EE:
        // the browser keeps the real name encrypted in the attachment meta.
        name: req.serverE2ee ? 'Encrypted file' : cleanUploadName(req.file.originalname),
        size: req.file.size,
        mime: req.file.mimetype
      });
    });
  });

  // Live-room upload membership (v15.28): HTTP room uploads must prove
  // they belong to someone currently in the room (participant id or the
  // device id whose hash realtime stored at join). Dormant rooms with
  // nobody live keep the legacy path during the rollout; once a room is
  // occupied, outsiders who merely know the code get 403 not-in-room.
  const roomUploadIdentity = (req, body = {}) => ({
    participantId: String(req.query?.participantId || req.query?.addedById || body?.participantId || body?.addedById || ''),
    deviceId: String(req.query?.deviceId || body?.deviceId || '')
  });
  const roomUploadIdentitySupplied = (identity) => Boolean(identity.participantId || identity.deviceId);
  const roomUploadAllowed = (code, identity) => {
    if (!rooms.hasLiveParticipants(code)) return true;
    return rooms.hasLiveParticipant(code, identity);
  };

  const uploadLimit = rateLimiter({ windowMs: 60_000, max: 30 });
  const upload = multer({
    storage: multer.diskStorage({
      destination(req, file, callback) {
        try {
          const directory = path.join(uploadsDir, req.roomCode);
          mkdirSync(directory, { recursive: true });
          callback(null, directory);
        } catch (error) {
          callback(error);
        }
      },
      filename(req, file, callback) {
        const extension = path.extname(file.originalname).toLowerCase();
        callback(null, `${randomUUID()}${extension}`);
      }
    }),
    limits: { fileSize: MAX_VIDEO_UPLOAD_BYTES, files: 1 },
    fileFilter(req, file, callback) {
      const extension = path.extname(file.originalname).toLowerCase();
      // Block double extensions like photo.jpg.exe and script-y names.
      const dangerous = dangerousUploadName(file.originalname);
      if (dangerous) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      if (!UPLOAD_EXTENSIONS.has(extension)) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      // Actual bytes are checked by verifiedUploadMime() after multer.
      callback(null, true);
    }
  });

  app.post('/api/rooms/:code/upload', uploadLimit, async (req, res, next) => {
    const code = normalizeCode(req.params.code);
    if (!isValidCode(code)) {
      req.resume();
      return res.status(400).json({ error: 'invalid-code' });
    }
    if (!(await rooms.codeExists(code))) {
      req.resume();
      return res.status(404).json({ error: 'room-not-found' });
    }
    req.roomCode = code;
    const queryIdentity = roomUploadIdentity(req);
    if (rooms.hasLiveParticipants(code) && roomUploadIdentitySupplied(queryIdentity)
      && !roomUploadAllowed(code, queryIdentity)) {
      req.resume();
      return res.status(403).json({ error: 'not-in-room' });
    }

    upload.single('file')(req, res, async (error) => {
      if (error) return next(error);
      if (!req.file) return res.status(400).json({ error: 'missing-file' });
      if (!roomUploadAllowed(code, roomUploadIdentity(req, req.body || {}))) {
        try { await fs.unlink(req.file.path); } catch { /* ignore */ }
        return res.status(403).json({ error: 'not-in-room' });
      }
      let verifiedMime;
      try {
        verifiedMime = await verifiedUploadMime(req.file, UPLOAD_EXTENSIONS, UPLOAD_MIME_TYPES);
      } catch (error) {
        try { await fs.unlink(req.file.path); } catch (cleanupError) { return next(cleanupError); }
        return next(error);
      }
      if (!verifiedMime) {
        await fs.unlink(req.file.path);
        return res.status(415).json({ error: 'unsupported-file-type' });
      }
      if (req.file.size > maxUploadBytesForAttachment({ mime: verifiedMime, name: req.file.originalname })) {
        await fs.unlink(req.file.path);
        return res.status(413).json({ error: 'limit_file_size' });
      }
      const guardFailure = hushGuardHttpFailure(await hushGuard.inspectFile(req.file.path, { route: 'room-attachment' }));
      if (guardFailure) {
        await fs.unlink(req.file.path);
        return res.status(guardFailure.status).json({ error: guardFailure.error });
      }
      if (roomStore) {
        try {
          await roomStore.uploadFile(code, req.file.filename, req.file.path, verifiedMime);
        } catch (storeError) {
          try { await fs.unlink(req.file.path); } catch { /* ignore */ }
          return next(storeError);
        }
      }
      res.status(201).json({
        url: `/uploads/${code}/${req.file.filename}`,
        name: cleanUploadName(req.file.originalname),
        size: req.file.size,
        mime: verifiedMime
      });
    });
  });

  // Custom room soundboard: upload an audio clip for THIS room only.
  // The file lives in uploads/<code>/board/ and is deleted completely
  // when the last person leaves the room (see realtime leave()) or when
  // the idle room is cleaned up. Cap: 12 sounds, 2 MB each, audio only.
  // Shared board upload: audio `file` (required) + optional cover `image`.
  const boardUploadFields = (dirFor) => multer({
    storage: multer.diskStorage({
      destination(req, file, callback) {
        try {
          const directory = dirFor(req);
          mkdirSync(directory, { recursive: true });
          callback(null, directory);
        } catch (error) { callback(error); }
      },
      filename(req, file, callback) {
        callback(null, `${randomUUID()}${path.extname(file.originalname).toLowerCase()}`);
      }
    }),
    limits: { fileSize: MAX_BOARD_AUDIO_BYTES, files: 2 },
    fileFilter(req, file, callback) {
      const extension = path.extname(file.originalname).toLowerCase();
      const dangerous = dangerousUploadName(file.originalname);
      if (file.fieldname === 'image') {
        if (dangerous || !BOARD_IMAGE_EXTENSIONS.has(extension) || !BOARD_IMAGE_MIME_TYPES.has(file.mimetype)) {
          const error = new Error('unsupported-file-type');
          error.status = 415;
          return callback(error);
        }
        return callback(null, true);
      }
      const mimeOk = BOARD_AUDIO_MIME_TYPES.has(file.mimetype) || String(file.mimetype || '').startsWith('audio/')
        || String(file.mimetype || '').startsWith('video/webm');
      if (dangerous || !BOARD_AUDIO_EXTENSIONS.has(extension) || !mimeOk) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      callback(null, true);
    }
  }).fields([{ name: 'file', maxCount: 1 }, { name: 'image', maxCount: 1 }]);

  const boardUploadRoom = boardUploadFields((req) => path.join(uploadsDir, req.roomCode, 'board'));

  app.post('/api/rooms/:code/soundboard', uploadLimit, async (req, res, next) => {
    const code = normalizeCode(req.params.code);
    if (!isValidCode(code)) { req.resume(); return res.status(400).json({ error: 'invalid-code' }); }
    if (!(await rooms.codeExists(code))) { req.resume(); return res.status(404).json({ error: 'room-not-found' }); }
    req.roomCode = code;
    const queryIdentity = roomUploadIdentity(req);
    if (rooms.hasLiveParticipants(code) && roomUploadIdentitySupplied(queryIdentity)
      && !roomUploadAllowed(code, queryIdentity)) {
      req.resume();
      return res.status(403).json({ error: 'not-in-room' });
    }
    boardUploadRoom(req, res, async (error) => {
      if (error) return next(error);
      req.file = req.files?.file?.[0] || null;
      const imageFile = req.files?.image?.[0] || null;
      if (imageFile && imageFile.size > MAX_BOARD_IMAGE_BYTES) {
        try { await fs.unlink(imageFile.path); } catch {}
        try { if (req.file) await fs.unlink(req.file.path); } catch {}
        return res.status(413).json({ error: 'limit_file_size' });
      }
      if (!req.file) {
        try { if (imageFile) await fs.unlink(imageFile.path); } catch {}
        return res.status(400).json({ error: 'missing-file' });
      }
      if (!roomUploadAllowed(code, roomUploadIdentity(req, req.body || {}))) {
        try { await fs.unlink(req.file.path); } catch {}
        try { if (imageFile) await fs.unlink(imageFile.path); } catch {}
        return res.status(403).json({ error: 'not-in-room' });
      }
      let audioMime;
      let imageMime = null;
      try {
        audioMime = await verifiedUploadMime(req.file, BOARD_AUDIO_EXTENSIONS, BOARD_AUDIO_MIME_TYPES);
        if (imageFile) imageMime = await verifiedUploadMime(imageFile, BOARD_IMAGE_EXTENSIONS, BOARD_IMAGE_MIME_TYPES);
      } catch (error) {
        try { await fs.unlink(req.file.path); } catch (cleanupError) { return next(cleanupError); }
        try { if (imageFile) await fs.unlink(imageFile.path); } catch (cleanupError) { return next(cleanupError); }
        return next(error);
      }
      if (!audioMime || (imageFile && !imageMime)) {
        try { await fs.unlink(req.file.path); } catch {}
        try { if (imageFile) await fs.unlink(imageFile.path); } catch {}
        return res.status(415).json({ error: 'unsupported-file-type' });
      }
      const audioGuardFailure = hushGuardHttpFailure(await hushGuard.inspectFile(req.file.path, { route: 'room-soundboard-audio' }));
      const imageGuardFailure = imageFile
        ? hushGuardHttpFailure(await hushGuard.inspectFile(imageFile.path, { route: 'room-soundboard-cover' }))
        : null;
      const guardFailure = audioGuardFailure || imageGuardFailure;
      if (guardFailure) {
        try { await fs.unlink(req.file.path); } catch {}
        try { if (imageFile) await fs.unlink(imageFile.path); } catch {}
        return res.status(guardFailure.status).json({ error: guardFailure.error });
      }
      req.file.mimetype = audioMime;
      if (imageFile) imageFile.mimetype = imageMime;
      if (roomStore) {
        try {
          await roomStore.uploadFile(code, `board/${req.file.filename}`, req.file.path, audioMime);
          if (imageFile) await roomStore.uploadFile(code, `board/${imageFile.filename}`, imageFile.path, imageMime);
        } catch (storeError) {
          try { await fs.unlink(req.file.path); } catch { /* ignore */ }
          if (imageFile) { try { await fs.unlink(imageFile.path); } catch { /* ignore */ } }
          return next(storeError);
        }
      }
      try {
        const room = await rooms.getOrCreate(code);
        if ((room.customSounds || []).length >= MAX_CUSTOM_SOUNDS_PER_ROOM) {
          try { await fs.unlink(req.file.path); } catch { /* ignore */ }
          try { if (imageFile) await fs.unlink(imageFile.path); } catch { /* ignore */ }
          return res.status(409).json({ error: 'board-full' });
        }
        const emojiId = CUSTOM_EMOJI_SET.has(String(req.body?.emojiId)) ? String(req.body.emojiId) : 'star';
        // A25: addedById is display/permission data — only accept it if it
        // is a live participant id, otherwise the upload is anonymous
        // (delete permission then falls back to host-only).
        const claimedId = String(req.body?.addedById || '');
        const claimedBy = cleanUploadName(req.body?.addedBy || '').slice(0, 32);
        const live = room.participants?.get(claimedId);
        const sound = normalizeCustomSound({
          id: randomUUID(),
          name: cleanUploadName(req.body?.name || req.file.originalname).slice(0, 40),
          emojiId,
          url: `/uploads/${code}/board/${req.file.filename}`,
          imageUrl: imageFile ? `/uploads/${code}/board/${imageFile.filename}` : '',
          size: req.file.size,
          mime: req.file.mimetype,
          addedById: live ? claimedId : '',
          addedBy: live ? (live.name || claimedBy) : '',
          createdAt: Date.now()
        }, code);
        if (!sound) {
          try { await fs.unlink(req.file.path); } catch { /* ignore */ }
          try { if (imageFile) await fs.unlink(imageFile.path); } catch { /* ignore */ }
          return res.status(400).json({ error: 'invalid-sound' });
        }
        const saved = await rooms.addCustomSound(room, sound);
        if (!saved) {
          try { await fs.unlink(req.file.path); } catch { /* ignore */ }
          try { if (imageFile) await fs.unlink(imageFile.path); } catch { /* ignore */ }
          return res.status(409).json({ error: 'board-full' });
        }
        io.to(`room:${code}`).emit('soundboard:added', { sound: saved });
        res.status(201).json({ sound: saved });
      } catch (err) { next(err); }
    });
  });

  /* -------- Server icon image (server settings permission) -------- */
  const serverIconUpload = multer({
    storage: multer.diskStorage({
      destination(req, file, callback) {
        try {
          const directory = path.join(uploadsDir, `server-${req.serverId}`);
          mkdirSync(directory, { recursive: true });
          callback(null, directory);
        } catch (error) { callback(error); }
      },
      filename(req, file, callback) {
        // Fixed name: a new icon replaces the old one, no orphans accumulate.
        callback(null, `icon${path.extname(file.originalname).toLowerCase()}`);
      }
    }),
    limits: { fileSize: MAX_SERVER_ICON_BYTES, files: 1 },
    fileFilter(req, file, callback) {
      const extension = path.extname(file.originalname).toLowerCase();
      const dangerous = dangerousUploadName(file.originalname);
      if (dangerous || !BOARD_IMAGE_EXTENSIONS.has(extension) || !BOARD_IMAGE_MIME_TYPES.has(file.mimetype)) {
        const error = new Error('unsupported-file-type');
        error.status = 415;
        return callback(error);
      }
      callback(null, true);
    }
  });

  app.post('/api/servers/:id/icon', serverLimit, requireServerSession, async (req, res, next) => {
    const serverId = String(req.params.id || '');
    if (!isValidServerId(serverId)) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    const server = servers.get(serverId);
    if (!server) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    const actor = req.serverSession.deviceId;
    if (!actor || !servers.hasPermission(server, actor, 'manage_settings')) { req.resume(); return res.status(403).json({ error: 'not-admin' }); }
    req.serverId = serverId;
    serverIconUpload.single('file')(req, res, async (error) => {
      if (error) return next(error);
      if (!req.file) return res.status(400).json({ error: 'missing-file' });
      let verifiedMime;
      try {
        verifiedMime = await verifiedUploadMime(req.file, BOARD_IMAGE_EXTENSIONS, BOARD_IMAGE_MIME_TYPES);
      } catch (error) {
        try { await fs.unlink(req.file.path); } catch (cleanupError) { return next(cleanupError); }
        return next(error);
      }
      if (!verifiedMime) {
        await fs.unlink(req.file.path);
        return res.status(415).json({ error: 'unsupported-file-type' });
      }
      const guardFailure = hushGuardHttpFailure(await hushGuard.inspectFile(req.file.path, { route: 'server-icon' }));
      if (guardFailure) {
        await fs.unlink(req.file.path);
        return res.status(guardFailure.status).json({ error: guardFailure.error });
      }
      req.file.mimetype = verifiedMime;
      // Remove a previous icon with a different extension.
      try {
        const dir = path.join(uploadsDir, `server-${serverId}`);
        for (const old of await fs.readdir(dir)) {
          if (/^icon\./i.test(old) && old !== req.file.filename) {
            try { await fs.unlink(path.join(dir, old)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      const iconUrl = `/uploads/server-${serverId}/${req.file.filename}`;
      try {
        await persistServerUpload(serverId, req.file.filename, req.file);
      } catch (error) {
        try { await fs.unlink(req.file.path); } catch { /* ignore */ }
        return next(error);
      }
      let updated;
      try {
        updated = await servers.updateSettings(serverId, actor, { iconUrl });
      } catch (error) {
        return next(error);
      }
      if (!updated) {
        try { await fs.unlink(req.file.path); } catch { /* ignore */ }
        return res.status(403).json({ error: 'not-admin' });
      }
      io.to(`server:${serverId}`).emit('server:channels:updated', { server: servers.broadcastSummary(updated) });
      res.status(201).json({ server: servers.publicSummary(updated, actor), iconUrl });
    });
  });

  /* -------- Permanent server custom sounds (audio + optional cover) -------- */
  const serverBoardUpload = boardUploadFields((req) => path.join(uploadsDir, `server-${req.serverId}`, 'board'));

  app.post('/api/servers/:id/soundboard', serverLimit, requireServerSession, async (req, res, next) => {
    const serverId = String(req.params.id || '');
    if (!isValidServerId(serverId)) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    const server = servers.get(serverId);
    if (!server) { req.resume(); return res.status(404).json({ error: 'server-not-found' }); }
    const actor = req.serverSession.deviceId;
    if (!actor || !servers.isMember(server, actor) || servers.isBanned(server, actor)) {
      req.resume();
      return res.status(403).json({ error: 'not-member' });
    }
    req.serverId = serverId;
    serverBoardUpload(req, res, async (error) => {
      if (error) return next(error);
      req.file = req.files?.file?.[0] || null;
      const imageFile = req.files?.image?.[0] || null;
      const cleanup = async () => {
        try { if (req.file) await fs.unlink(req.file.path); } catch { /* ignore */ }
        try { if (imageFile) await fs.unlink(imageFile.path); } catch { /* ignore */ }
      };
      if (imageFile && imageFile.size > MAX_BOARD_IMAGE_BYTES) { await cleanup(); return res.status(413).json({ error: 'limit_file_size' }); }
      if (!req.file) { await cleanup(); return res.status(400).json({ error: 'missing-file' }); }
      let audioMime;
      let imageMime = null;
      try {
        audioMime = await verifiedUploadMime(req.file, BOARD_AUDIO_EXTENSIONS, BOARD_AUDIO_MIME_TYPES);
        if (imageFile) imageMime = await verifiedUploadMime(imageFile, BOARD_IMAGE_EXTENSIONS, BOARD_IMAGE_MIME_TYPES);
      } catch (error) {
        await cleanup();
        return next(error);
      }
      if (!audioMime || (imageFile && !imageMime)) {
        await cleanup();
        return res.status(415).json({ error: 'unsupported-file-type' });
      }
      const audioGuardFailure = hushGuardHttpFailure(await hushGuard.inspectFile(req.file.path, { route: 'server-soundboard-audio' }));
      const imageGuardFailure = imageFile
        ? hushGuardHttpFailure(await hushGuard.inspectFile(imageFile.path, { route: 'server-soundboard-cover' }))
        : null;
      const guardFailure = audioGuardFailure || imageGuardFailure;
      if (guardFailure) { await cleanup(); return res.status(guardFailure.status).json({ error: guardFailure.error }); }
      req.file.mimetype = audioMime;
      if (imageFile) imageFile.mimetype = imageMime;
      if ((server.customSounds || []).length >= MAX_CUSTOM_SOUNDS_PER_SERVER) { await cleanup(); return res.status(409).json({ error: 'board-full' }); }
      try {
        await persistServerUpload(serverId, `board/${req.file.filename}`, req.file);
        if (imageFile) await persistServerUpload(serverId, `board/${imageFile.filename}`, imageFile);
      } catch (error) {
        await cleanup();
        return next(error);
      }
      let sound;
      try {
        sound = await servers.addCustomSound(serverId, {
          id: randomUUID(),
          name: cleanUploadName(req.body?.name || req.file.originalname).slice(0, 40),
          emojiId: cleanEmojiId(req.body?.emojiId),
          url: `/uploads/server-${serverId}/board/${req.file.filename}`,
          imageUrl: imageFile ? `/uploads/server-${serverId}/board/${imageFile.filename}` : '',
          size: req.file.size,
          mime: req.file.mimetype,
          addedById: actor,
          addedBy: String(req.body?.addedBy || '').slice(0, 32),
          createdAt: Date.now()
        });
      } catch (error) {
        await cleanup();
        return next(error);
      }
      if (!sound) { await cleanup(); return res.status(400).json({ error: 'invalid-sound' }); }
      io.to(`server:${serverId}`).emit('server:soundboard:added', { sound });
      res.status(201).json({ sound });
    });
  });

  // Site-admin panel page (v15.15, hidden route — no visible nav link).
  // The page is only a shell; all data stays behind /api/admin/* auth.
  app.get('/admin', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(publicDir, 'admin.html'));
  });

  // Hush Store + public profiles (v15.8). /u/<deviceId> is a shareable page
  // for one device's public name, avatar, and equipped store items.
  app.get('/store', (req, res) => {
    res.sendFile(path.join(publicDir, 'store.html'));
  });

  app.get('/u/:deviceId', (req, res) => {
    res.sendFile(path.join(publicDir, 'profile.html'));
  });

  // Hush Designer (v15.9): anyone can design + publish store items.
  app.get('/designer', (req, res) => {
    res.sendFile(path.join(publicDir, 'designer.html'));
  });

  app.get('/r/:code', (req, res) => {
    res.sendFile(path.join(publicDir, 'room.html'));
  });

  // Servers are a separate page/system from rooms.
  app.get('/s/:id', (req, res) => {
    res.sendFile(path.join(publicDir, 'server.html'));
  });

  app.use('/uploads', async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD')) return next();

    const serverMatch = /^\/(server-srv_[a-z0-9]{6,20})\/(.+)$/i.exec(req.path);
    if (serverMatch && serverStore) {
      let relativePath;
      try {
        relativePath = serverMatch[2].split('/').map((segment) => decodeURIComponent(segment)).join('/');
      } catch {
        return res.status(400).end();
      }
      try {
        const file = await serverStore.downloadFile(serverMatch[1].slice('server-'.length), relativePath);
        if (!file) return res.status(404).end();
        const isText = TEXT_UPLOAD_EXTENSION.test(relativePath);
        res.setHeader('Content-Type', isText ? 'text/plain; charset=utf-8' : file.contentType);
        res.setHeader('Content-Length', file.buffer.length);
        if (!INLINE_UPLOAD_EXTENSION.test(relativePath) && !isText) res.setHeader('Content-Disposition', 'attachment');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"
        );
        if (req.method === 'HEAD') return res.end();
        return res.send(file.buffer);
      } catch (error) {
        return next(error);
      }
    }

    const roomMatch = /^\/([A-Z0-9]{4,12})\/(.+)$/i.exec(req.path);
    if (roomMatch && roomStore) {
      const code = roomMatch[1].toUpperCase();
      let relativePath;
      try {
        relativePath = roomMatch[2].split('/').map((segment) => decodeURIComponent(segment)).join('/');
      } catch {
        return res.status(400).end();
      }
      try {
        const file = await roomStore.downloadFile(code, relativePath);
        if (!file) return next();
        const isText = TEXT_UPLOAD_EXTENSION.test(relativePath);
        const mime = isText ? 'text/plain; charset=utf-8' : file.contentType;
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', file.buffer.length);
        if (!INLINE_UPLOAD_EXTENSION.test(relativePath) && !isText) res.setHeader('Content-Disposition', 'attachment');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"
        );
        if (req.method === 'HEAD') return res.end();
        return res.send(file.buffer);
      } catch {
        // Fall back to local disk/static.
        return next();
      }
    }

    return next();
  });

  app.use(
    '/uploads',
    express.static(uploadsDir, {
      fallthrough: false,
      maxAge: '1h',
      setHeaders(res, filePath) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (TEXT_UPLOAD_EXTENSION.test(filePath)) {
          // Force inert text: send() honours an existing Content-Type, so
          // .html/.json/.log are never served as executable documents.
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        }
        if (!INLINE_UPLOAD_EXTENSION.test(filePath) && !TEXT_UPLOAD_EXTENSION.test(filePath)) {
          res.setHeader('Content-Disposition', 'attachment');
        }
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"
        );
      }
    })
  );

  app.use(
    express.static(publicDir, {
      etag: true,
      // HTML never caches (always fresh room shell). JS/CSS revalidate
      // quickly via ETag (304, no re-download) instead of full refetch
      // on every reload — less bandwidth, faster joins, lower ping noise.
      setHeaders(res, filePath) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (/\.html$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache');
        } else if (/\.(?:js|css)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
        } else if (/\.(?:wav|svg|png|ico)$/i.test(filePath)) {
          // v12.3: emoji/sticker assets are requested with a cache-busting
          // version (?v=twemoji-1), so immutable is safe for them. Every
          // other binary revalidates hourly instead of serving stale
          // files after an update (the "emojis didn't change" bug).
          const isVersionedAsset = /[/\\](?:emoji|sticker)[/\\]/i.test(filePath);
          res.setHeader('Cache-Control', isVersionedAsset ? 'public, max-age=86400, immutable' : 'public, max-age=3600, must-revalidate');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600');
        }
      }
    })
  );

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ error: 'not-found' });
    }
    return res.status(404).sendFile(path.join(publicDir, '404.html'));
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error?.name === 'MulterError') {
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: error.code.toLowerCase() });
    }
    if (error?.status) {
      return res.status(error.status).json({ error: error.message });
    }
    metrics.recordError(error?.code || 'internal-error');
    log.error?.('Unhandled request error', error);
    return res.status(500).json({ error: 'internal-error' });
  });

  let started = false;
  let cleanupStarted = false;
  let serverCleanupTimer = null;
  let uploadCleanupTimer = null;
  let feedbackTimer = null;

  return {
    app,
    server,
    io,
    rooms,
    servers,
    feedback,
    audit,
    store,
    accounts,
    roomKeys,
    metrics,
    realtime,
    adminPanel,
    config: { publicDir, dataDir, uploadsDir, storeBackend: store?.backend || 'custom' },
    async start(listenPort = port, listenHost = host) {
      if (started) return server.address();
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, listenHost);
      });
      if (!cleanupStarted) {
        rooms.startCleanup();
        cleanupStarted = true;
      }
      if (serverStore && !serverCleanupTimer) {
        const runFileCleanup = () => {
          serverStore.cleanupOrphans().catch((error) => {
            log.error?.('Supabase orphan-file cleanup failed:', error);
          });
        };
        runFileCleanup();
        serverCleanupTimer = setInterval(runFileCleanup, 24 * 60 * 60 * 1000);
        serverCleanupTimer.unref?.();
      }
      if (!uploadCleanupTimer) {
        // Hourly sweep of orphaned room/server uploads: files that no
        // message or board references and that are older than
        // HUSH_UPLOAD_TTL_DAYS (default 7 days) are deleted.
        const runUploadCleanup = () => {
          Promise.allSettled([
            rooms.pruneOrphanUploads(),
            servers.pruneOrphanUploads()
          ]).then((results) => {
            for (const result of results) {
              if (result.status === 'rejected') {
                log.error?.('Orphan upload cleanup failed:', result.reason);
              }
            }
          });
        };
        runUploadCleanup();
        uploadCleanupTimer = setInterval(runUploadCleanup, 60 * 60 * 1000);
        uploadCleanupTimer.unref?.();
      }
      if (feedback && typeof feedback.maintain === 'function' && !feedbackTimer) {
        const runFeedbackMaintenance = () => {
          Promise.resolve(feedback.maintain()).catch((error) => {
            log.error?.('Feedback maintenance failed:', error);
          });
        };
        runFeedbackMaintenance();
        // Hourly is enough: the lifecycle is measured in days, and every
        // read also refreshes the ✓ ranking.
        feedbackTimer = setInterval(runFeedbackMaintenance, 60 * 60 * 1000);
        feedbackTimer.unref?.();
      }
      started = true;
      return server.address();
    },
    async stop() {
      rooms.stopCleanup();
      cleanupStarted = false;
      try { await realtime.stop(); } catch { /* ignore */ }
      if (serverCleanupTimer) clearInterval(serverCleanupTimer);
      serverCleanupTimer = null;
      if (uploadCleanupTimer) clearInterval(uploadCleanupTimer);
      uploadCleanupTimer = null;
      if (feedbackTimer) clearInterval(feedbackTimer);
      feedbackTimer = null;
      if (started) {
        // io.close() already closes the HTTP server; never wait forever.
        const withTimeout = (promise, ms) =>
          Promise.race([promise, new Promise((r) => setTimeout(r, ms))]);
        await withTimeout(
          new Promise((resolve) => {
            try { io.close(() => resolve()); } catch { resolve(); }
          }),
          5000
        );
        if (server.listening) {
          await withTimeout(
            new Promise((resolve) => server.close(() => resolve())),
            5000
          );
        }
      }
      await audit.stop().catch(() => {});
      try { await redisPub?.quit?.(); } catch { try { redisPub?.disconnect?.(); } catch { /* ignore */ } }
      try { await redisSub?.quit?.(); } catch { try { redisSub?.disconnect?.(); } catch { /* ignore */ } }
      started = false;
    }
  };
}
