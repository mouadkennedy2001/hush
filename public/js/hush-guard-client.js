import { validateUploadFile } from './upload-utils.js';

// Control characters, bidi overrides/isolates, zero-width and BOM. These are
// the classic "photo.jpg<U+202E>exe" disguise family.
const DECEPTIVE_NAME_CHARACTERS = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/i;
const MAX_CLIENT_NAME_LENGTH = 240;

// Extensions a browser/OS may execute or auto-open. Upload-utils still owns
// the allow-list; this is an extra layer aimed at double extensions such as
// "invoice.exe.pdf" where the final (allowed) extension hides the first one.
const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'com', 'bat', 'cmd', 'msi', 'msix', 'msp', 'scr', 'pif', 'cpl',
  'hta', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'ps1', 'psm1', 'reg',
  'jar', 'sh', 'bash', 'zsh', 'fish', 'py', 'pyc', 'rb', 'pl', 'php',
  'jsp', 'asp', 'aspx', 'cgi', 'lnk', 'url', 'iso', 'img', 'vhd', 'vhdx',
  'app', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'dll', 'so', 'dylib',
  'docm', 'xlsm', 'pptm', 'xlam', 'xll'
]);

function normalizeName(name) {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(DECEPTIVE_NAME_CHARACTERS, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when a filename uses hiding tricks (bidi, trailing dot/space, double extension). */
export function hasDeceptiveFileName(rawName) {
  const raw = String(rawName ?? '');
  if (!raw || raw.length > MAX_CLIENT_NAME_LENGTH) return true;
  if (DECEPTIVE_NAME_CHARACTERS.test(raw)) return true;
  const name = normalizeName(raw);
  if (!name) return true;
  // Dotfiles and Windows trailing dots/spaces are the "invisible extension"
  // trick (".jpg " or "photo.jpg." can be treated as an executable).
  if (name.startsWith('.') || /[.\s]$/.test(name)) return true;
  const parts = name.toLowerCase().split('.');
  if (parts.length < 2) return false;
  const extensions = parts.slice(1).filter(Boolean);
  // Any executable segment anywhere in a multi-extension name is suspicious,
  // e.g. "invoice.exe.pdf" or "photo.jpg.exe".
  return extensions.some((extension) => EXECUTABLE_EXTENSIONS.has(extension));
}

// Browser-side preflight only; the server remains authoritative and performs AV scanning.
export function inspectClientUpload(file) {
  if (!file || hasDeceptiveFileName(file.name)) {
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
  // Validate BOTH the raw and the fully-decoded form: a double-encoded ".."
  // or an encoded slash must never reach an <img>/<a> URL.
  if (!url.startsWith(prefix) || !decoded.startsWith(prefix)) return null;
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  if (decoded.includes('..') || decoded.includes('\\')) return null;
  return url;
}
