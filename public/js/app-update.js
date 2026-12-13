/**
 * Desktop-app auto-update banner (v15.5).
 *
 * The Rust shell checks GitHub Releases shortly after startup and, when
 * a newer build exists, emits `hush:update-available` with
 * { version, assetUrl, assetName }. This module listens for that event
 * (inside the desktop app only) and shows a small banner:
 * [Update now] downloads the installer through Rust (`download_update`)
 * and launches it (`launch_installer`, /S on Windows); [Later] dismisses
 * it until the next app start. If the Tauri bridge rejects the invoke
 * (e.g. the page origin is treated as remote), we open the GitHub
 * Releases page instead — updating must never dead-end.
 */

import { getLanguage } from './i18n.js';
import { inDesktopApp } from './app-prompt.js';

const RELEASES_URL = 'https://github.com/mouadkennedy2001/hush/releases/latest';
const DISMISSED_PREFIX = 'hush:updateDismissed:';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

function tauriCore() {
  const t = typeof window !== 'undefined' ? window.__TAURI__ : null;
  return t && t.core && typeof t.core.invoke === 'function' ? t.core : null;
}

// v15.9 bridge resolver: on remote (https) pages `window.__TAURI__` is
// sometimes absent while the IPC function still exists. Fall back to
// `window.__TAURI_INTERNALS__.invoke`, and finally to a minimal shim.
function tauriInvoke() {
  const core = tauriCore();
  if (core) return (name, args) => core.invoke(name, args || {});
  const internals = typeof window !== 'undefined' ? window.__TAURI_INTERNALS__ : null;
  if (internals && typeof internals.invoke === 'function') {
    return (name, args) => internals.invoke(name, args || {});
  }
  return null;
}

function errorText(error) {
  if (!error) return 'unknown error';
  if (typeof error === 'string') return error;
  return String(error.message || error);
}

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function dismissedFor(version) {
  try {
    return sessionStorage.getItem(DISMISSED_PREFIX + version) === '1';
  } catch {
    return false;
  }
}

function rememberDismissed(version) {
  try {
    sessionStorage.setItem(DISMISSED_PREFIX + version, '1');
  } catch { /* ignore */ }
}

async function runUpdate(info, statusEl, updateButton) {
  const invoke = tauriInvoke();
  updateButton.disabled = true;
  statusEl.hidden = false;
  statusEl.textContent = pick(
    'Downloading and installing the update… Hush will restart.',
    'جارٍ تنزيل التحديث وتثبيته… سيُعاد تشغيل Hush.'
  );
  const openDirect = () => {
    const url = info && info.assetUrl ? String(info.assetUrl) : RELEASES_URL;
    window.open(url, '_blank', 'noopener');
  };
  if (!invoke) {
    statusEl.textContent = pick(
      'Automatic install is unavailable in this window — opening the download directly.',
      'التثبيت التلقائي غير متاح في هذه النافذة — سنفتح التنزيل مباشرة.'
    );
    openDirect();
    updateButton.disabled = false;
    return;
  }
  // v15.9: one Rust command does check + download + launch. One retry,
  // then fall back to the direct asset link with the real error shown.
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await invoke('install_update');
      statusEl.textContent = pick('Installing… Hush will restart.', 'جارٍ التثبيت… سيُعاد تشغيل Hush.');
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        statusEl.textContent = pick('Retrying the update…', 'جارٍ إعادة محاولة التحديث…');
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
    }
  }
  statusEl.textContent = pick(
    `Automatic install failed (${errorText(lastError)}). Opening the download directly — run the installer to finish.`,
    `تعذّر التثبيت التلقائي (${errorText(lastError)}). سنفتح التنزيل مباشرة — شغّل المثبت لإكمال التحديث.`
  );
  openDirect();
  updateButton.disabled = false;
}

export function showUpdateBanner(info) {
  if (!info || !info.version || document.querySelector('.app-update')) return;
  if (dismissedFor(info.version)) return;

  const banner = el('div', 'app-prompt app-update');
  banner.setAttribute('role', 'complementary');

  const textWrap = el('div', 'app-prompt-text');
  textWrap.appendChild(el('strong', 'app-prompt-title',
    pick(`Hush ${info.version} is available`, `Hush ${info.version} متاح الآن`)));
  textWrap.appendChild(el('span', 'app-prompt-desc',
    pick('Update now to get the newest version of the desktop app.',
      'حدّث الآن للحصول على أحدث إصدار من تطبيق سطح المكتب.')));
  banner.appendChild(textWrap);

  const status = el('p', 'app-prompt-note');
  status.hidden = true;

  const actions = el('div', 'app-prompt-actions');
  const updateButton = el('button', 'app-prompt-open', pick('Update now', 'حدّث الآن'));
  updateButton.type = 'button';
  updateButton.addEventListener('click', () => runUpdate(info, status, updateButton));

  const laterButton = el('button', 'app-prompt-stay', pick('Later', 'لاحقًا'));
  laterButton.type = 'button';
  laterButton.addEventListener('click', () => {
    rememberDismissed(info.version);
    banner.remove();
  });

  const closeButton = el('button', 'app-prompt-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', pick('Dismiss', 'إغلاق'));
  closeButton.addEventListener('click', () => {
    rememberDismissed(info.version);
    banner.remove();
  });

  actions.append(updateButton, laterButton, closeButton);
  banner.append(actions, status);
  document.body.appendChild(banner);
}

let listening = false;

/**
 * Entry point for room/server/landing pages. No-ops outside the desktop
 * app. Also asks Rust for a fresh check result in case the event fired
 * before this page finished loading.
 */
export function initAppUpdate() {
  if (typeof window === 'undefined' || !document.body) return;
  if (!inDesktopApp()) return;
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.event || typeof tauri.event.listen !== 'function') return;

  if (!listening) {
    listening = true;
    tauri.event.listen('hush:update-available', (event) => {
      showUpdateBanner(event && event.payload ? event.payload : {});
    }).catch(() => { /* event bridge unavailable */ });
  }

  const invoke = tauriInvoke();
  if (invoke) {
    invoke('check_for_update')
      .then((info) => { if (info) showUpdateBanner(info); })
      .catch(() => { /* Rust will emit the event when a check completes */ });
  }
}
