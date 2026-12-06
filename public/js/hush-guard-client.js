import { validateUploadFile } from './upload-utils.js';

const DECEPTIVE_NAME_CHARACTERS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/i;

// Browser-side preflight only; the server remains authoritative and performs AV scanning.
export function inspectClientUpload(file) {
  if (!file || DECEPTIVE_NAME_CHARACTERS.test(String(file.name || ''))) {
    return { ok: false, problem: 'unsupported' };
  }
  const problem = validateUploadFile(file);
  return { ok: !problem, problem };
}

export function safeClientAttachmentUrl(url, prefix = '/uploads/') {
  if (typeof url !== 'string' || /[\u0000-\u001f\u007f]/.test(url)) return null;
  if (url.startsWith('blob:')) return url;
  let decoded = url;
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch { return null; }
  if (!url.startsWith(prefix) || decoded.includes('..') || decoded.includes('\\')) return null;
  return url;
}