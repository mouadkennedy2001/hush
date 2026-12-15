/**
 * Unified site-admin panel backend (v15.15).
 *
 * One authenticated surface (`/api/admin/*`, page at `/admin`) that manages
 * EVERY deployment from a single screen: localhost, the Render instance and
 * the Vercel instance. Authentication is the scrypt-hashed admin key
 * (src/admin-auth.js) exchanged for a short-lived HMAC session token; the
 * plain key is never stored, logged, or sent back to the browser.
 *
 * Cross-site view: the panel server probes each configured site's public
 * /api/health server-side (no CORS, no key in the browser), and — when this
 * deployment carries HUSH_ADMIN_KEY in its env — additionally asks peers
 * for their counts /api/admin/remote-summary.
 *
 * v15.16 full management: registered accounts (disable/enable with
 * login+session enforcement, revoke sessions, verify, change email,
 * reset password, and permanent delete behind a typed-email
 * confirmation), every device, and uploaded files (list, per-owner
 * usage, delete) — on the local deployment and, through
 * server-to-server peer endpoints authenticated with the admin key,
 * on Render/Vercel too. Reversible moderation (rooms/servers/feedback),
 * announcement + maintenance remain. EVERY mutating action is written
 * to the shared audit log.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import express from 'express';

import { createAdminAuth } from './admin-auth.js';
import { hashValue } from './security.js';
import { cleanDeviceId, isValidServerId } from './servers.js';
import { isValidCode, normalizeCode } from './rooms.js';

export const ADMIN_VERSION = '1.1.0';

export const DEFAULT_ADMIN_SITES = [
  { id: 'render', name: 'Render', url: 'https://hush-u0w6.onrender.com' },
  { id: 'vercel', name: 'Vercel', url: 'https://hush-five-chi.vercel.app' }
];

const UNSAFE_TEXT = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function cleanAdminText(value, max = 240) {
  return String(value ?? '').replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Same sliding-window limiter shape as app.js (kept local for a self-contained router). */
export function makeRateLimiter({ windowMs, max, sweepMs = Math.max(windowMs * 4, 60_000) }) {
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

/* ---------------- Announcement + maintenance settings ---------------- */

export class AdminSettingsStore {
  #state = { announcementEn: '', announcementAr: '', maintenance: false, updatedAt: 0 };
  #saveChain = Promise.resolve();

  constructor({ dataDir, log = console } = {}) {
    this.dataDir = dataDir || null;
    this.file = dataDir ? path.join(dataDir, 'admin-settings.json') : null;
    this.log = log;
  }

  async init() {
    if (!this.file) return this;
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.#state = {
        announcementEn: cleanAdminText(parsed.announcementEn),
        announcementAr: cleanAdminText(parsed.announcementAr),
        maintenance: parsed.maintenance === true,
        updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0
      };
    } catch (error) {
      if (error.code !== 'ENOENT') this.log?.warn?.('admin-settings.json unreadable, starting fresh:', error.message);
    }
    return this;
  }

  isMaintenance() {
    return this.#state.maintenance === true;
  }

  publicView() {
    return {
      maintenance: this.isMaintenance(),
      announcementEn: this.#state.announcementEn,
      announcementAr: this.#state.announcementAr,
      updatedAt: this.#state.updatedAt
    };
  }

  async update(patch = {}) {
    if (typeof patch.announcementEn === 'string') this.#state.announcementEn = cleanAdminText(patch.announcementEn);
    if (typeof patch.announcementAr === 'string') this.#state.announcementAr = cleanAdminText(patch.announcementAr);
    if (typeof patch.maintenance === 'boolean') this.#state.maintenance = patch.maintenance;
    this.#state.updatedAt = Date.now();
    await this.#queueSave();
    return this.publicView();
  }

  async #queueSave() {
    if (!this.file) return;
    const write = this.#saveChain.then(async () => {
      const temp = `${this.file}.tmp`;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(temp, JSON.stringify(this.#state, null, 2), 'utf8');
      await fs.rename(temp, this.file);
    });
    this.#saveChain = write.catch((error) => {
      this.log?.warn?.('Could not persist admin settings:', error.message);
    });
    return this.#saveChain;
  }
}

/** Express guard: while maintenance is on, new rooms/servers return 503. */
export function createMaintenanceGuard(settings) {
  return (req, res, next) => {
    if (settings?.isMaintenance?.()) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(503).json({ error: 'maintenance' });
    }
    return next();
  };
}

/* ---------------- Cross-site probing ---------------- */

function validSiteUrl(raw) {
  try {
    const url = new URL(String(raw ?? ''));
    if (url.username || url.password) return null;
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) return null;
    url.pathname = url.pathname.replace(/\/+$/g, '');
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function parseAdminSites(env = process.env) {
  const raw = String(env.HUSH_ADMIN_SITES || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const sites = [];
        for (const entry of parsed.slice(0, 8)) {
          const url = validSiteUrl(entry?.url);
          if (!url) continue;
          sites.push({
            id: cleanAdminText(entry?.id || entry?.name || url, 32) || url,
            name: cleanAdminText(entry?.name || entry?.id || url, 48) || url,
            url
          });
        }
        if (sites.length) return sites;
      }
    } catch {
      // fall through to defaults
    }
  }
  return DEFAULT_ADMIN_SITES.map((s) => ({ ...s }));
}

async function fetchJsonWithTimeout(fetchImpl, url, { headers = {}, timeoutMs = 6000, method = 'GET', body = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal, redirect: 'error', method, body: body !== null ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
    return { status: res.status, ok: res.ok, json };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- Router ---------------- */

export function createAdminRouter({
  rooms,
  servers,
  feedback,
  audit,
  metrics,
  accounts,
  store,
  dataDir,
  log = console,
  env = process.env,
  auth = null,
  settings = null,
  version = '',
  healthExtra = null,
  uploadsDir = null,
  serverStore = null,
  fetchImpl = fetch
} = {}) {
  const adminAuth = auth || createAdminAuth({ env });
  const adminSettings = settings || new AdminSettingsStore({ dataDir, log });
  const router = express.Router();
  const unlockLimit = makeRateLimiter({ windowMs: 60_000, max: 6 });
  const peerLimit = makeRateLimiter({ windowMs: 60_000, max: 30 });
  const actionLimit = makeRateLimiter({ windowMs: 60_000, max: 120 });

  let sitesCache = { at: 0, value: null };

  const record = (req, type, detail = '') => {
    try {
      audit?.record?.({
        type,
        actor: 'site-admin',
        detail: cleanAdminText(detail, 200),
        ipHash: hashValue(String(req?.ip || 'unknown'), 'admin')
      });
    } catch { /* audit is best-effort */ }
  };

  const requireAdmin = (req, res, next) => {
    const result = adminAuth.verifyToken(adminAuth.tokenFromRequest(req));
    if (!result.ok) return res.status(401).json({ error: 'admin-session-required' });
    req.adminExpiresAt = result.expiresAt;
    return next();
  };

  /* Peer guard (v15.16): a peer deployment may present either a panel
   * session token (same-browser use) or the plain admin key in
   * X-Hush-Admin-Key (server-to-server). The plain key exists only in
   * server env vars — never in browser code. */
  const requirePeer = async (req, res, next) => {
    try {
      const tokenOk = adminAuth.verifyToken(adminAuth.tokenFromRequest(req)).ok;
      const peerKey = String(req.get('X-Hush-Admin-Key') || '');
      const keyOk = peerKey ? await adminAuth.verify(peerKey) : false;
      if (!tokenOk && !keyOk) {
        record(req, 'admin.remote.denied');
        return res.status(401).json({ error: 'admin-session-required' });
      }
      return next();
    } catch (error) { return next(error); }
  };

  const httpError = (code, status) => {
    const error = new Error(code);
    error.code = code;
    error.status = status;
    return error;
  };

  const ACCOUNT_ERROR_STATUS = {
    'account-not-found': 404,
    'device-not-found': 404,
    'invalid-email': 400,
    'email-in-use': 409,
    'weak-password': 400,
    'invalid-action': 400,
    'delete-confirmation-required': 400,
    'admin-secret-required': 503,
    'auth-rate-limited': 429,
    'auth-upstream': 502
  };

  function sendAccountError(res, error) {
    const code = String(error?.code || 'action-failed');
    const status = Number(error?.status) || ACCOUNT_ERROR_STATUS[code] || 400;
    return res.status(status).json({ error: code });
  }

  function findConfiguredSite(siteId) {
    const id = String(siteId || 'current');
    if (id === 'current') return null;
    return parseAdminSites(env).find((s) => s.id === id) || null;
  }

  async function proxyToPeer(site, { method = 'GET', route, body = null } = {}) {
    const peerKey = adminAuth.peerKeyForPeers();
    if (!peerKey) {
      return { status: 503, ok: false, json: { ok: false, error: 'peer-key-not-configured' } };
    }
    const headers = { 'X-Hush-Admin-Key': peerKey };
    if (body !== null) headers['Content-Type'] = 'application/json';
    try {
      return await fetchJsonWithTimeout(fetchImpl, `${site.url}${route}`, { headers, method, body, timeoutMs: 10_000 });
    } catch {
      return { status: 502, ok: false, json: null };
    }
  }

  /* ----- Accounts (v15.16): full management, every action dispatched
   * through one function so local, proxied and peer calls behave
   * identically and every mutation lands in the audit log. ----- */

  async function executeAccountAction(body = {}) {
    if (!accounts) throw httpError('accounts-unavailable', 503);
    const action = String(body.action || '');
    const id = String(body.id || '');
    switch (action) {
      case 'disable': return accounts.adminSetAccountDisabled(id, true);
      case 'enable': return accounts.adminSetAccountDisabled(id, false);
      case 'revoke-sessions': return accounts.adminRevokeAccountSessions(id);
      case 'verify': return accounts.adminSetAccountVerified(id, true);
      case 'unverify': return accounts.adminSetAccountVerified(id, false);
      case 'reset-password': return accounts.adminResetAccountPassword(id, body.password ?? '');
      case 'change-email': return accounts.adminChangeAccountEmail(id, body.email ?? '');
      case 'revoke-device': return { device: await accounts.adminRevokeDeviceAny(body.deviceId ?? '') };
      case 'delete': {
        const list = await accounts.adminListAccounts({ limit: 1000 });
        const target = list.find((a) => a.id === id);
        if (!target) throw httpError('account-not-found', 404);
        if (String(body.confirmEmail || '').trim().toLowerCase() !== String(target.email || '').toLowerCase()) {
          throw httpError('delete-confirmation-required', 400);
        }
        return accounts.adminDeleteAccount(id, { uploadsDir });
      }
      default: throw httpError('invalid-action', 400);
    }
  }

  async function localAccountsPayload(query = '') {
    const [list, devices] = await Promise.all([
      accounts?.adminListAccounts ? accounts.adminListAccounts({ query: String(query || ''), limit: 1000 }) : [],
      accounts?.adminListDevices ? accounts.adminListDevices() : []
    ]);
    return {
      ok: true,
      site: 'current',
      backend: accounts?.backend || 'local',
      persistence: accounts?.persistence || 'local',
      accounts: list,
      devices,
      guestDevices: devices.filter((d) => d.guest)
    };
  }

  /* ----- Files (v15.16): bounded walk of the local uploads tree.
   * Layout: rooms at <CODE>/ (+board/), servers at server-<id>/<channel>/
   * (+board/), profile pictures at profiles/<deviceId>.<ext>. Supabase
   * Storage server files contribute per-server byte totals only (the
   * store exposes no list/delete API). ----- */

  const MAX_LISTED_FILES = 5000;

  function fileRecord(relativePath, stat) {
    const parts = relativePath.split('/');
    const name = parts[parts.length - 1] || relativePath;
    let ownerType = 'room';
    let ownerId = parts[0] || '';
    let channelId = '';
    if (parts[0] === 'profiles') {
      ownerType = 'profile';
      ownerId = name.replace(/\.[^.]+$/, '');
    } else if (String(parts[0]).startsWith('server-')) {
      ownerType = 'server';
      ownerId = parts[0].slice('server-'.length);
      channelId = parts[1] || '';
    } else {
      channelId = parts[1] === 'board' ? 'board' : (parts[1] || '');
    }
    return {
      path: relativePath,
      name,
      ext: (path.extname(name) || '').toLowerCase(),
      ownerType,
      ownerId,
      channelId,
      size: stat.size,
      modifiedAt: Math.trunc(stat.mtimeMs)
    };
  }

  async function listLocalFiles() {
    const files = [];
    if (!uploadsDir) return { files, truncated: false };
    let truncated = false;
    const walk = async (dir, rel, depth) => {
      if (truncated) return;
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (truncated) return;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        const childAbs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 3) await walk(childAbs, childRel, depth + 1);
        } else if (entry.isFile()) {
          let stat;
          try { stat = await fs.stat(childAbs); } catch { continue; }
          files.push(fileRecord(childRel, stat));
          if (files.length >= MAX_LISTED_FILES) { truncated = true; return; }
        }
      }
    };
    await walk(uploadsDir, '', 0);
    files.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return { files, truncated };
  }

  async function collectFilesData() {
    const { files, truncated } = await listLocalFiles();
    const usageByKey = new Map();
    const addUsage = (ownerType, ownerId, bytes, remote) => {
      const key = `${ownerType}:${ownerId}`;
      const row = usageByKey.get(key) || { ownerType, ownerId, bytes: 0, fileCount: 0, remote: Boolean(remote) };
      row.bytes += Number(bytes) || 0;
      row.fileCount += 1;
      if (remote) row.remote = true;
      usageByKey.set(key, row);
    };
    for (const file of files) addUsage(file.ownerType, file.ownerId, file.size, false);
    // Supabase Storage mirrors: totals per server (no listing available).
    if (serverStore?.getServerFileBytes) {
      for (const server of servers?.list?.() || []) {
        try {
          const bytes = await serverStore.getServerFileBytes(server.id);
          if (bytes) {
            const key = `server:${server.id}`;
            const row = usageByKey.get(key) || { ownerType: 'server', ownerId: server.id, bytes: 0, fileCount: 0, remote: true };
            row.bytes += Number(bytes) || 0;
            row.remote = true;
            usageByKey.set(key, row);
          }
        } catch { /* per-server totals are best-effort */ }
      }
    }
    const usage = [...usageByKey.values()].sort((a, b) => b.bytes - a.bytes);
    return {
      ok: true,
      site: 'current',
      backend: serverStore ? 'supabase+local' : 'local',
      files,
      usage,
      totalBytes: usage.reduce((sum, u) => sum + u.bytes, 0),
      listedFiles: files.length,
      truncated
    };
  }

  async function deleteLocalFile(rawPath) {
    if (!uploadsDir) throw httpError('files-unavailable', 503);
    const rel = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.split('/').includes('..')) throw httpError('invalid-path', 400);
    const root = path.resolve(uploadsDir);
    const resolved = path.resolve(root, rel);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw httpError('invalid-path', 400);
    let stat;
    try { stat = await fs.stat(resolved); } catch { throw httpError('file-not-found', 404); }
    if (!stat.isFile()) throw httpError('invalid-path', 400);
    // Symlink/junction hardening: the lexical containment check above can be
    // bypassed by a link inside uploadsDir pointing outside it. Resolve both
    // paths for real and require the real target to stay inside the real
    // uploads root before unlinking anything.
    let realRoot;
    let realTarget;
    try {
      [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
    } catch { throw httpError('file-not-found', 404); }
    const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const foldedRoot = fold(path.resolve(realRoot));
    const foldedTarget = fold(path.resolve(realTarget));
    if (foldedTarget !== foldedRoot && !foldedTarget.startsWith(`${foldedRoot}${path.sep}`)) {
      throw httpError('invalid-path', 400);
    }
    await fs.unlink(resolved);
    return { path: rel, size: stat.size };
  }

  const adminServerSummary = (server) => ({
    id: server.id,
    name: server.name,
    description: server.description || '',
    ownerName: server.ownerName || '',
    ownerDeviceId: server.ownerDeviceId || null,
    createdAt: server.createdAt ?? 0,
    memberCount: new Set([server.ownerDeviceId, ...(server.members || []).map((m) => m.deviceId)].filter(Boolean)).size,
    members: (server.members || []).slice(0, 200).map((m) => ({
      deviceId: m.deviceId,
      name: m.name || '',
      joinedAt: m.joinedAt ?? 0,
      pictureUrl: m.pictureUrl || ''
    })),
    channels: (server.channels || []).map((c) => ({ id: c.id, name: c.name, type: c.type })),
    banned: (server.banned || []).slice(0, 100).map((b) => ({ deviceId: b.deviceId, name: b.name || '', until: b.until ?? null })),
    e2ee: { enabled: Boolean(server.e2ee?.enabled), kid: server.e2ee?.kid || '' }
  });

  const localSummary = async () => {
    const serverList = servers?.list?.() || [];
    return {
      version,
      roomsCount: await rooms.currentRoomCount(),
      serversCount: serverList.length,
      servers: serverList.slice(0, 100).map((s) => ({
        id: s.id,
        name: s.name || '',
        memberCount: new Set([s.ownerDeviceId, ...(s.members || []).map((m) => m.deviceId)].filter(Boolean)).size,
        channelCount: (s.channels || []).length
      })),
      feedback: feedback?.getStats?.() || null,
      uptimeSec: Math.round(process.uptime())
    };
  };

  const buildOverview = async () => {
    const serverList = servers?.list?.() || [];
    let catalogCount = null;
    try {
      const catalog = await store?.getCatalog?.();
      catalogCount = Array.isArray(catalog) ? catalog.length : null;
    } catch { /* store backend optional */ }
    return {
      ok: true,
      generatedAt: Date.now(),
      version,
      health: {
        rooms: await rooms.currentRoomCount(),
        servers: serverList.length,
        membersTotal: serverList.reduce((sum, s) => sum + new Set([s.ownerDeviceId, ...(s.members || []).map((m) => m.deviceId)].filter(Boolean)).size, 0),
        uptimeSec: Math.round(process.uptime()),
        accounts: {
          backend: accounts?.backend || 'local',
          persistence: accounts?.persistence || 'local',
          emailConfigured: Boolean(accounts?.emailConfigured)
        },
        store: { backend: store?.backend || 'custom', catalogCount },
        feedback: feedback?.getStats?.() || null,
        audit: audit?.stats?.() || null,
        ...(typeof healthExtra === 'function' ? healthExtra() : {})
      },
      rooms: (rooms?.listSummaries?.() || []).slice(0, 100),
      servers: serverList.slice(0, 100).map(adminServerSummary),
      feedback: feedback?.list?.({}) || { suggestions: [], reports: [] },
      audit: audit?.list?.({ limit: 60 }) || [],
      metrics: metrics?.snapshot?.() || null,
      settings: adminSettings.publicView()
    };
  };

  /* ----- unlock / session ----- */

  router.post('/unlock', unlockLimit, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ok = await adminAuth.verify(req.body?.key ?? '');
    if (!ok) {
      record(req, 'admin.unlock.denied');
      return res.status(401).json({ error: 'invalid-admin-key' });
    }
    const { token, expiresAt } = adminAuth.issueToken();
    record(req, 'admin.unlock');
    return res.json({ ok: true, token, expiresAt });
  });

  router.get('/session', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, expiresAt: req.adminExpiresAt });
  });

  /* ----- public announcement (banner on the public pages) ----- */

  router.get('/announcement', (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.json({ ok: true, ...adminSettings.publicView() });
  });

  /* ----- server-to-server peer summary (counts only) ----- */

  router.get('/remote-summary', peerLimit, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const tokenOk = adminAuth.verifyToken(adminAuth.tokenFromRequest(req)).ok;
    const peerKey = String(req.get('X-Hush-Admin-Key') || '');
    const keyOk = peerKey ? await adminAuth.verify(peerKey) : false;
    if (!tokenOk && !keyOk) {
      record(req, 'admin.remote.denied');
      return res.status(401).json({ error: 'admin-session-required' });
    }
    return res.json({ ok: true, ...(await localSummary()) });
  });

  /* ----- dashboard data ----- */

  router.get('/overview', requireAdmin, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await buildOverview());
    } catch (error) { next(error); }
  });

  router.get('/sites', requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const force = req.query?.force === '1';
    if (!force && sitesCache.value && Date.now() - sitesCache.at < 10_000) {
      return res.json({ ok: true, cached: true, sites: sitesCache.value });
    }
    const host = String(req.get('host') || '').replace(/[\s"'<>]/g, '');
    const selfOrigin = host ? `${req.protocol}://${host}` : '';
    const peerKey = adminAuth.peerKeyForPeers();
    const peerHeaders = peerKey ? { 'X-Hush-Admin-Key': peerKey } : {};

    const probe = async (site) => {
      const base = { id: site.id, name: site.name, url: site.url, online: false, latencyMs: null, health: null, summary: null, error: null };
      try {
        const started = Date.now();
        const healthRes = await fetchJsonWithTimeout(fetchImpl, `${site.url}/api/health`);
        base.latencyMs = Date.now() - started;
        if (!healthRes.ok || !healthRes.json) {
          base.error = `http-${healthRes.status || 'network'}`;
          return base;
        }
        base.online = true;
        base.health = healthRes.json;
        if (peerKey) {
          try {
            const summaryRes = await fetchJsonWithTimeout(fetchImpl, `${site.url}/api/admin/remote-summary`, { headers: peerHeaders });
            if (summaryRes.ok && summaryRes.json?.ok) base.summary = summaryRes.json;
          } catch { /* counts are a bonus; health already proves liveness */ }
        }
        return base;
      } catch {
        base.error = 'unreachable';
        return base;
      }
    };

    const configured = parseAdminSites(env);
    const sites = [];
    if (selfOrigin) {
      const selfEntry = {
        id: 'current', name: 'This deployment', url: selfOrigin,
        online: true, latencyMs: 0, error: null,
        health: {
          ok: true, version,
          rooms: await rooms.currentRoomCount(),
          uptime: Math.round(process.uptime()),
          ...(typeof healthExtra === 'function' ? healthExtra() : {})
        },
        summary: await localSummary()
      };
      sites.push(selfEntry);
    }
    const remote = await Promise.all(
      configured
        .filter((s) => s.url !== selfOrigin)
        .map((s) => probe(s))
    );
    const all = [...sites, ...remote];
    sitesCache = { at: Date.now(), value: all };
    return res.json({ ok: true, cached: false, sites: all });
  });

  /* ----- accounts & devices (v15.16) ----- */

  router.get('/remote-accounts', peerLimit, requirePeer, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await localAccountsPayload(req.query.q || ''));
    } catch (error) { return next(error); }
  });

  router.post('/remote-accounts/action', peerLimit, requirePeer, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await executeAccountAction(req.body || {});
      record(req, `admin.account.${String(req.body?.action || '')}`, String(req.body?.id || ''));
      return res.json({ ok: true, ...result });
    } catch (error) { return sendAccountError(res, error); }
  });

  router.get('/accounts', requireAdmin, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const siteId = String(req.query.site || 'current');
      if (siteId !== 'current') {
        const site = findConfiguredSite(siteId);
        if (!site) return res.status(404).json({ error: 'unknown-site' });
        const proxied = await proxyToPeer(site, {
          method: 'GET',
          route: `/api/admin/remote-accounts?q=${encodeURIComponent(String(req.query.q || ''))}`
        });
        return res.status(proxied.status).json(proxied.json || { ok: false, error: 'peer-unreachable' });
      }
      return res.json(await localAccountsPayload(req.query.q || ''));
    } catch (error) { return next(error); }
  });

  router.post('/accounts/action', actionLimit, requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const siteId = String(req.body?.site || 'current');
    try {
      if (siteId !== 'current') {
        const site = findConfiguredSite(siteId);
        if (!site) return res.status(404).json({ error: 'unknown-site' });
        const { site: _ignored, ...forwardBody } = req.body || {};
        const proxied = await proxyToPeer(site, { method: 'POST', route: '/api/admin/remote-accounts/action', body: forwardBody });
        if (proxied.ok) record(req, `admin.account.remote.${String(req.body?.action || '')}`, `${siteId} ${String(req.body?.id || '')}`.trim());
        return res.status(proxied.status).json(proxied.json || { ok: false, error: 'peer-unreachable' });
      }
      const result = await executeAccountAction(req.body || {});
      record(req, `admin.account.${String(req.body?.action || '')}`, String(req.body?.id || ''));
      return res.json({ ok: true, ...result });
    } catch (error) { return sendAccountError(res, error); }
  });

  /* ----- files (v15.16) ----- */

  router.get('/remote-files', peerLimit, requirePeer, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await collectFilesData());
    } catch (error) { return next(error); }
  });

  router.post('/remote-files/delete', peerLimit, requirePeer, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const deleted = await deleteLocalFile(req.body?.path);
      record(req, 'admin.file.delete', deleted.path);
      return res.json({ ok: true, deleted });
    } catch (error) { return sendAccountError(res, error); }
  });

  router.get('/files', requireAdmin, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const siteId = String(req.query.site || 'current');
      if (siteId !== 'current') {
        const site = findConfiguredSite(siteId);
        if (!site) return res.status(404).json({ error: 'unknown-site' });
        const proxied = await proxyToPeer(site, { method: 'GET', route: '/api/admin/remote-files' });
        return res.status(proxied.status).json(proxied.json || { ok: false, error: 'peer-unreachable' });
      }
      return res.json(await collectFilesData());
    } catch (error) { return next(error); }
  });

  router.post('/files/delete', actionLimit, requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const siteId = String(req.body?.site || 'current');
    try {
      if (siteId !== 'current') {
        const site = findConfiguredSite(siteId);
        if (!site) return res.status(404).json({ error: 'unknown-site' });
        const proxied = await proxyToPeer(site, { method: 'POST', route: '/api/admin/remote-files/delete', body: { path: req.body?.path || '' } });
        if (proxied.ok) record(req, 'admin.file.remote-delete', `${siteId} ${String(req.body?.path || '')}`.trim());
        return res.status(proxied.status).json(proxied.json || { ok: false, error: 'peer-unreachable' });
      }
      const deleted = await deleteLocalFile(req.body?.path);
      record(req, 'admin.file.delete', deleted.path);
      return res.json({ ok: true, deleted });
    } catch (error) { return sendAccountError(res, error); }
  });

  /* ----- statistics (v15.16): 14-day series for the charts ----- */

  router.get('/stats', requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const dayKey = (ts) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const series = [];
    const byDay = new Map();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let i = 13; i >= 0; i -= 1) {
      const day = new Date(today.getTime() - i * 86_400_000);
      const row = { day: dayKey(day.getTime()), accounts: 0, audit: 0 };
      byDay.set(row.day, row);
      series.push(row);
    }
    let accountList = [];
    try { accountList = await accounts?.adminListAccounts?.({ limit: 1000 }) || []; } catch { /* stats degrade */ }
    for (const account of accountList) {
      const row = byDay.get(dayKey(account.createdAt || 0));
      if (row) row.accounts += 1;
    }
    let auditEntries = [];
    try { auditEntries = audit?.list?.({ limit: 500 }) || []; } catch { /* ignore */ }
    for (const entry of auditEntries) {
      const row = byDay.get(dayKey(entry.at || entry.createdAt || 0));
      if (row) row.audit += 1;
    }
    let filesTotal = { bytes: 0, count: 0 };
    try {
      const data = await collectFilesData();
      filesTotal = { bytes: data.totalBytes || 0, count: data.listedFiles || 0 };
    } catch { /* ignore */ }
    const devices = accountList.reduce((sum, a) => sum + (a.deviceCount || 0), 0);
    return res.json({
      ok: true,
      generatedAt: Date.now(),
      days: 14,
      series,
      totals: {
        accounts: accountList.length,
        disabled: accountList.filter((a) => a.disabled).length,
        verified: accountList.filter((a) => a.emailVerified).length,
        devices,
        filesBytes: filesTotal.bytes,
        filesCount: filesTotal.count
      },
      feedback: feedback?.getStats?.() || null
    });
  });

  /* ----- reversible moderation ----- */

  router.post('/rooms/:code/close', actionLimit, requireAdmin, async (req, res, next) => {
    try {
      const code = normalizeCode(decodeURIComponent(req.params.code));
      if (!isValidCode(code)) return res.status(400).json({ error: 'invalid-code' });
      const closed = req.body?.closed !== false;
      const done = await rooms.setAdminClosed(code, closed);
      if (!done) return res.status(404).json({ error: 'room-not-found' });
      record(req, closed ? 'admin.room.close' : 'admin.room.reopen', code);
      if (closed) {
        // Evict anyone currently inside so the close takes effect now, not
        // only on the next join attempt.
        try {
          const room = rooms.get(code);
          for (const p of room?.participants?.values?.() || []) {
            const socket = req.app?.locals?.io?.sockets?.sockets?.get?.(p.id);
            socket?.emit?.('room:error', { error: 'room-closed', adminClosed: true });
            socket?.disconnect?.(true);
          }
        } catch { /* eviction is best-effort; joins stay blocked regardless */ }
      }
      return res.json({ ok: true, code, adminClosed: closed });
    } catch (error) { return next(error); }
  });

  router.post('/servers/:id/ban', actionLimit, requireAdmin, async (req, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!isValidServerId(id)) return res.status(400).json({ error: 'invalid-server' });
      const server = servers.get(id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      const deviceId = cleanDeviceId(req.body?.deviceId);
      if (!deviceId) return res.status(400).json({ error: 'invalid-device' });
      const minutes = Math.min(43_200, Math.max(1, Math.trunc(Number(req.body?.minutes) || 1440)));
      const ban = await servers.ban(id, server.ownerDeviceId, deviceId, req.body?.name || '', minutes);
      if (!ban) return res.status(409).json({ error: 'ban-rejected' });
      record(req, 'admin.server.ban', `${id} ${servers.memberIdFor?.(deviceId) || ''}`.trim());
      // v15.24 review: evict the banned device's live sockets from this
      // server now (the room-close route already did this for rooms);
      // otherwise the ban only bites on the next join attempt.
      try {
        const sockets = req.app?.locals?.io?.sockets?.sockets;
        for (const socket of sockets?.values?.() || []) {
          if (socket.data?.serverId === id && socket.data?.serverDeviceId === deviceId) {
            socket.emit?.('server:error', { error: 'banned' });
            socket.disconnect?.(true);
          }
        }
      } catch { /* eviction is best-effort; joins stay blocked regardless */ }
      return res.json({ ok: true, ban: { deviceId: ban.deviceId, until: ban.until } });
    } catch (error) { return next(error); }
  });

  router.post('/servers/:id/unban', actionLimit, requireAdmin, async (req, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!isValidServerId(id)) return res.status(400).json({ error: 'invalid-server' });
      const server = servers.get(id);
      if (!server) return res.status(404).json({ error: 'server-not-found' });
      const deviceId = cleanDeviceId(req.body?.deviceId);
      if (!deviceId) return res.status(400).json({ error: 'invalid-device' });
      const done = await servers.unban(id, server.ownerDeviceId, deviceId);
      if (!done) return res.status(404).json({ error: 'not-banned' });
      record(req, 'admin.server.unban', `${id} ${servers.memberIdFor?.(deviceId) || ''}`.trim());
      return res.json({ ok: true });
    } catch (error) { return next(error); }
  });

  router.post('/feedback/action', actionLimit, requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Fresh object built server-side: client input can never smuggle
    // `trusted` (or a raw token) into FeedbackStore.admin().
    const result = await feedback.admin({
      trusted: true,
      action: String(req.body?.action || ''),
      id: String(req.body?.id || ''),
      // Owner reply texts (EN/AR) for set-reply. Author/badges are never
      // forwarded — FeedbackStore fixes them server-side (mouad).
      textEn: typeof req.body?.textEn === 'string' ? req.body.textEn : '',
      textAr: typeof req.body?.textAr === 'string' ? req.body.textAr : ''
    });
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    record(req, 'admin.feedback', `${String(req.body?.action || '')} ${String(req.body?.id || '')}`.trim());
    return res.json({ ok: true, ...result });
  });

  router.post('/settings', actionLimit, requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const view = await adminSettings.update({
      announcementEn: typeof req.body?.announcementEn === 'string' ? req.body.announcementEn : undefined,
      announcementAr: typeof req.body?.announcementAr === 'string' ? req.body.announcementAr : undefined,
      maintenance: typeof req.body?.maintenance === 'boolean' ? req.body.maintenance : undefined
    });
    record(req, 'admin.settings', view.maintenance ? 'maintenance-on' : 'maintenance-off');
    return res.json({ ok: true, settings: view });
  });

  router.get('/audit', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 60)));
    res.json({ ok: true, entries: audit?.list?.({ limit }) || [], stats: audit?.stats?.() || null });
  });

  return { router, auth: adminAuth, settings: adminSettings };
}

export default { createAdminRouter, AdminSettingsStore, createMaintenanceGuard, parseAdminSites, DEFAULT_ADMIN_SITES };
