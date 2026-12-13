/**
 * "Download desktop app" buttons (v15.5).
 *
 * Buttons marked [data-desktop-download] download the installer that
 * matches the visitor's operating system from the latest GitHub Release:
 * Windows -> NSIS setup.exe, macOS -> .dmg, Linux -> .deb (falls back to
 * AppImage / the releases page). The asset URL is resolved from the
 * GitHub Releases API (repos/mouadkennedy2001/hush/releases/latest) so
 * the button always points at the newest build; when the API is
 * unreachable or rate-limited we fall back to the releases/latest page,
 * which still lets the visitor pick by hand. Buttons are hidden inside
 * the desktop app itself (there is nothing to download there).
 */

import { getLanguage } from './i18n.js';
import { inDesktopApp } from './app-prompt.js';

const API_URL = 'https://api.github.com/repos/mouadkennedy2001/hush/releases/latest';
const RELEASES_URL = 'https://github.com/mouadkennedy2001/hush/releases/latest';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

/** Visitor OS from the platform string (UA string is the fallback). */
export function detectDesktopOs(nav = typeof navigator !== 'undefined' ? navigator : {}) {
  const platform = String(nav.platform || nav.userAgent || '').toLowerCase();
  if (platform.includes('win')) return 'windows';
  if (platform.includes('mac')) return 'macos';
  if (platform.includes('linux') || platform.includes('x11')) return 'linux';
  return 'windows';
}

/**
 * Pick the best release asset for an OS. Asset names look like
 * Hush_15.8.0_x64-setup.exe / Hush_15.8.0_aarch64.dmg /
 * Hush_15.8.0_amd64.deb / Hush_15.8.0_amd64.AppImage.
 */
export function pickDesktopAsset(assets, os) {
  const list = Array.isArray(assets) ? assets : [];
  const names = (pattern) =>
    list.filter((a) => a && typeof a.name === 'string' && pattern.test(a.name));
  if (os === 'windows') {
    return names(/-setup\.exe$/i)[0] || names(/\.exe$/i)[0] || names(/\.msi$/i)[0] || null;
  }
  if (os === 'macos') {
    return names(/\.dmg$/i)[0] || null;
  }
  if (os === 'linux') {
    return names(/\.deb$/i)[0] || names(/\.appimage$/i)[0] || null;
  }
  return null;
}

let assetPromise = null;

/** Resolve { url, name } for the visitor's OS, or the releases page. */
export function resolveDesktopDownload(os = detectDesktopOs()) {
  if (!assetPromise) {
    assetPromise = fetch(API_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store'
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((release) => {
        const asset = pickDesktopAsset(release && release.assets, os);
        return asset && asset.browser_download_url
          ? { url: asset.browser_download_url, name: asset.name }
          : { url: RELEASES_URL, name: '' };
      })
      .catch(() => ({ url: RELEASES_URL, name: '' }));
  }
  return assetPromise;
}

function installClickHandler() {
  document.addEventListener('click', async (event) => {
    const button = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('[data-desktop-download]')
      : null;
    if (!button) return;
    event.preventDefault();
    button.disabled = true;
    try {
      const target = await resolveDesktopDownload();
      const anchor = document.createElement('a');
      anchor.href = target.url;
      if (target.name) anchor.download = target.name;
      anchor.rel = 'noopener';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      button.disabled = false;
    }
  });
}

let installed = false;

/** Wire every [data-desktop-download] button on the page. */
export function initDesktopDownload() {
  if (typeof document === 'undefined') return;
  if (inDesktopApp()) {
    document.querySelectorAll('[data-desktop-download]').forEach((node) => node.remove());
    return;
  }
  document.querySelectorAll('[data-desktop-download]').forEach((node) => {
    node.hidden = false;
    if (!node.getAttribute('aria-label')) {
      node.setAttribute('aria-label', pick('Download desktop app', 'حمّل تطبيق سطح المكتب'));
    }
    if (!node.title) {
      node.title = pick('Download desktop app', 'حمّل تطبيق سطح المكتب');
    }
  });
  if (installed) return;
  installed = true;
  installClickHandler();
}
