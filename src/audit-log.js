/**
 * Hush audit log (v15.2).
 *
 * A small, bounded, append-only event log shared by rooms and servers.
 * Every sensitive action (moderation, uploads, guard decisions, settings,
 * slash commands) lands here so hosts and moderators can answer "who did
 * what, when" without digging through stdout.
 *
 * Design rules:
 * - Memory is always bounded (ring buffer). A long-running process can never
 *   grow one array forever.
 * - Persistence is best-effort JSONL in <dataDir>/audit.log and never blocks
 *   a request: writes are serialised through one promise chain.
 * - Every field is sanitised (control/bidi characters stripped, length
 *   clamped) before it is stored or returned, so an audit entry can never be
 *   used as a stored-XSS vector by the admin UI.
 * - No secrets: callers pass event metadata only (never passwords/tokens).
 */

import path from 'node:path';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';

export const AUDIT_VERSION = '1.0.0';
export const DEFAULT_MAX_IN_MEMORY = 800;
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TYPE = 64;
const MAX_ACTOR = 48;
const MAX_DETAIL = 240;
const MAX_ID = 64;

const UNSAFE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function cleanAuditField(value, max = MAX_DETAIL) {
  return String(value ?? '')
    .replace(UNSAFE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function positiveInteger(value, fallback) {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export function sanitizeAuditEvent(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const type = cleanAuditField(raw.type, MAX_TYPE);
  if (!type) return null;
  const at = Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now();
  const entry = {
    at,
    type,
    actor: cleanAuditField(raw.actor, MAX_ACTOR) || 'system'
  };
  const detail = cleanAuditField(raw.detail, MAX_DETAIL);
  if (detail) entry.detail = detail;
  const serverId = cleanAuditField(raw.serverId, MAX_ID);
  if (serverId) entry.serverId = serverId;
  const roomCode = cleanAuditField(raw.roomCode, MAX_ID);
  if (roomCode) entry.roomCode = roomCode;
  const ipHash = cleanAuditField(raw.ipHash, MAX_ID);
  if (ipHash) entry.ipHash = ipHash;
  return entry;
}

export class AuditLog {
  #entries = [];
  #queue = Promise.resolve();
  #file = null;
  #persist;
  #maxInMemory;
  #maxFileBytes;
  #writtenBytes = 0;
  #total = 0;
  #dropped = 0;
  #log;
  #now;
  #initialised = false;

  constructor({
    dataDir = null,
    filePath = null,
    persist = true,
    maxInMemory = DEFAULT_MAX_IN_MEMORY,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    log = console,
    now = Date.now
  } = {}) {
    this.#maxInMemory = positiveInteger(maxInMemory, DEFAULT_MAX_IN_MEMORY);
    this.#maxFileBytes = positiveInteger(maxFileBytes, DEFAULT_MAX_FILE_BYTES);
    this.#persist = persist !== false;
    this.#log = log;
    this.#now = typeof now === 'function' ? now : Date.now;
    if (this.#persist) {
      this.#file = filePath || (dataDir ? path.join(dataDir, 'audit.log') : null);
    }
  }

  get filePath() { return this.#file; }

  /** Load the tail of the existing log. Never throws: a corrupt line is skipped. */
  async init() {
    if (this.#initialised) return this;
    this.#initialised = true;
    if (!this.#file) return this;
    try {
      await mkdir(path.dirname(this.#file), { recursive: true });
      const info = await stat(this.#file);
      // Only the tail matters for the in-memory view; read at most 2 MB and
      // let the ring buffer trim it. Older history stays in the file.
      const maxRead = Math.min(info.size, 2 * 1024 * 1024);
      const handle = await readFile(this.#file);
      const slice = maxRead === handle.length ? handle : handle.subarray(handle.length - maxRead);
      const text = slice.toString('utf8');
      const lines = text.split('\n').filter(Boolean);
      // If we started mid-line, drop the first fragment.
      if (slice.length !== handle.length) lines.shift();
      const parsed = [];
      for (const line of lines) {
        try {
          const entry = sanitizeAuditEvent(JSON.parse(line));
          if (entry) parsed.push(entry);
        } catch { /* skip a torn/corrupt line */ }
      }
      this.#entries = parsed.slice(-this.#maxInMemory);
      this.#total = this.#entries.length;
      this.#writtenBytes = info.size;
    } catch (error) {
      if (error?.code !== 'ENOENT') this.#log?.error?.('Audit log read failed:', error);
    }
    return this;
  }

  record(event = {}) {
    const entry = sanitizeAuditEvent({ ...event, at: event?.at ?? this.#now() });
    if (!entry) return null;
    this.#entries.push(entry);
    this.#total += 1;
    if (this.#entries.length > this.#maxInMemory) {
      this.#dropped += this.#entries.length - this.#maxInMemory;
      this.#entries.splice(0, this.#entries.length - this.#maxInMemory);
    }
    if (this.#file) {
      const line = `${JSON.stringify(entry)}\n`;
      this.#writtenBytes += Buffer.byteLength(line);
      this.#queue = this.#queue
        .then(() => appendFile(this.#file, line, 'utf8'))
        .catch((error) => this.#log?.error?.('Audit log write failed:', error));
      if (this.#writtenBytes > this.#maxFileBytes) {
        this.#writtenBytes = 0;
        this.#queue = this.#queue.then(() => this.#rotate()).catch(() => {});
      }
    }
    return entry;
  }

  async #rotate() {
    if (!this.#file) return;
    const keep = this.#entries.slice(-Math.min(this.#maxInMemory, 400));
    const text = keep.map((entry) => JSON.stringify(entry)).join('\n') + (keep.length ? '\n' : '');
    const temp = `${this.#file}.tmp`;
    try {
      await writeFile(temp, text, 'utf8');
      await rename(temp, this.#file);
      this.#writtenBytes = Buffer.byteLength(text);
      this.#log?.info?.('Audit log rotated');
    } catch (error) {
      this.#log?.error?.('Audit log rotation failed:', error);
      try { await rm(temp, { force: true }); } catch { /* ignore */ }
    }
  }

  /** Newest first, optionally filtered by server/room. */
  list({ serverId = null, roomCode = null, limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 20));
    const wantedServer = serverId ? String(serverId) : null;
    const wantedRoom = roomCode ? String(roomCode) : null;
    const out = [];
    for (let index = this.#entries.length - 1; index >= 0 && out.length < safeLimit; index -= 1) {
      const entry = this.#entries[index];
      if (wantedServer && entry.serverId !== wantedServer) continue;
      if (wantedRoom && entry.roomCode !== wantedRoom) continue;
      out.push({ ...entry });
    }
    return out;
  }

  stats() {
    // v15.23 review: no filePath — stats ride on public /api/health, and
    // the absolute server path is needless reconnaissance surface.
    return {
      version: AUDIT_VERSION,
      total: this.#total,
      kept: this.#entries.length,
      dropped: this.#dropped,
      persisted: Boolean(this.#file)
    };
  }

  async flush() {
    try { await this.#queue; } catch { /* logged already */ }
  }

  async stop() {
    await this.flush();
  }
}

export default AuditLog;
