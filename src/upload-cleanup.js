import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Default retention for uploads that nothing references any more. */
export const DEFAULT_UPLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Resolve the configured orphan-upload retention window.
 *
 * `HUSH_UPLOAD_TTL_DAYS` lets operators tune (or disable) the sweep. A
 * non-positive or non-numeric value falls back to the 7-day default.
 */
export function uploadTtlMsFromEnv(env = process.env) {
  const days = Number(env?.HUSH_UPLOAD_TTL_DAYS);
  if (!Number.isFinite(days) || days <= 0) return DEFAULT_UPLOAD_TTL_MS;
  return Math.min(days, 365) * 24 * 60 * 60 * 1000;
}

/**
 * Delete files under `root` that are older than `ttlMs` and NOT present in
 * `referenced` (relative paths, forward slashes). Empty subdirectories are
 * removed afterwards, and the root itself is removed when it ends up empty.
 *
 * Only files are touched. Anything the caller still references by relative
 * path is always kept, regardless of age.
 *
 * @returns {Promise<number>} number of files deleted
 */
export async function sweepUploadDir(root, referenced = new Set(), now = Date.now(), ttlMs = DEFAULT_UPLOAD_TTL_MS) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 0;
  const keep = referenced instanceof Set ? referenced : new Set(referenced || []);
  let removed = 0;

  const walk = async (dir, relDir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      const relative = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(absolute, relative);
        try {
          const remaining = await fs.readdir(absolute);
          if (remaining.length === 0) await fs.rmdir(absolute);
        } catch { /* in use or already gone */ }
        continue;
      }
      if (!entry.isFile() || keep.has(relative)) continue;
      let stat;
      try {
        stat = await fs.stat(absolute);
      } catch {
        continue;
      }
      if (now - stat.mtimeMs <= ttlMs) continue;
      try {
        await fs.unlink(absolute);
        removed += 1;
      } catch { /* raced with another sweep */ }
    }
  };

  await walk(root, '');
  // Drop the root too when everything inside was unreferenced and expired.
  try {
    if ((await fs.readdir(root)).length === 0) await fs.rmdir(root);
  } catch { /* missing root is fine */ }
  return removed;
}

/**
 * Collect relative upload paths from `/uploads/<prefix>/...` URLs.
 * Query strings and fragments are ignored; traversal-looking values are
 * discarded rather than normalised.
 */
export function collectUploadRefs(urls, prefix, into = new Set()) {
  for (const value of urls) {
    const url = String(value || '');
    if (!url.startsWith(prefix)) continue;
    const relative = url.slice(prefix.length).split(/[?#]/, 1)[0];
    if (!relative || relative.includes('..') || relative.includes('\\')) continue;
    into.add(relative);
  }
  return into;
}
