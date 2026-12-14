/**
 * Anonymized operational metrics (v15.12).
 *
 * Counters and error codes ONLY. `record()` runs every field through a
 * strict allowlist: event names and code strings are slug-checked,
 * numbers are clamped, and EVERYTHING else (emails, names, message
 * text, passwords, keys, IPs, device ids) is dropped before it can
 * reach a counter, a log line or the /api/health/metrics response.
 * This is the "monitor errors without seeing user content" layer: it
 * sits next to the sanitized audit log (src/audit-log.js), never
 * instead of it.
 */

const EVENT_RE = /^[a-z][a-z0-9_.-]{1,63}$/;
const CODE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ENUM_FIELDS = new Set(['backend', 'role', 'tier', 'platform']);
const STRING_FIELDS = new Set(['code']);
const NUMBER_FIELDS = new Set(['count', 'durationMs', 'size', 'status']);

function cleanCode(value) {
  const code = String(value ?? '').trim().toLowerCase();
  return CODE_RE.test(code) ? code : 'unknown';
}

function cleanEnum(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(text) ? text : 'unknown';
}

/** Return only allowlisted, sanitized fields — the privacy boundary. */
export function sanitizeMetricFields(fields = {}) {
  const clean = {};
  if (!fields || typeof fields !== 'object') return clean;
  for (const key of Object.keys(fields)) {
    if (STRING_FIELDS.has(key)) clean[key] = cleanCode(fields[key]);
    else if (ENUM_FIELDS.has(key)) clean[key] = cleanEnum(fields[key]);
    else if (NUMBER_FIELDS.has(key)) {
      const n = Number(fields[key]);
      if (Number.isFinite(n)) clean[key] = Math.min(Math.max(Math.round(n), 0), 10_000_000);
    }
    // Every other key is deliberately dropped (content/identity/secrets).
  }
  return clean;
}

export class AnonymizedMetrics {
  constructor({ startedAt = Date.now() } = {}) {
    this.startedAt = startedAt;
    this.events = new Map();
    this.errors = new Map();
    this.lastEventAt = new Map();
  }

  record(event, fields = {}) {
    const name = String(event ?? '').trim().toLowerCase();
    if (!EVENT_RE.test(name)) return null;
    const clean = sanitizeMetricFields(fields);
    this.events.set(name, (this.events.get(name) || 0) + (clean.count || 1));
    this.lastEventAt.set(name, Date.now());
    if (clean.code && clean.code !== 'ok') {
      this.errors.set(clean.code, (this.errors.get(clean.code) || 0) + (clean.count || 1));
    }
    return clean;
  }

  recordError(code) {
    const clean = cleanCode(code);
    this.errors.set(clean, (this.errors.get(clean) || 0) + 1);
    return clean;
  }

  snapshot(now = Date.now()) {
    return {
      uptimeMs: Math.max(0, now - this.startedAt),
      events: Object.fromEntries([...this.events.entries()].sort(([a], [b]) => a.localeCompare(b))),
      errors: Object.fromEntries([...this.errors.entries()].sort(([a], [b]) => a.localeCompare(b)))
    };
  }
}
