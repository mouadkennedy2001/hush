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
  const core = tauriCore();
  const fallback = () => window.open(RELEASES_URL, '_blank', 'noopener');
  if (!core) {
    fallback();
    return;
  }
  updateButton.disabled = true;
  statusEl.textContent = pick('Downloading the update…', 'جارٍ تنزيل التحديث…');
  statusEl.hidden = false;
  try {
    const filePath = await core.invoke('download_update', {
      url: info.assetUrl,
      name: info.assetName || ''
    });
    statusEl.textContent = pick('Installing… Hush will restart.', 'جارٍ التثبيت… سيُعاد تشغيل Hush.');
    await core.invoke('launch_installer', { path: String(filePath || '') });
  } catch {
    // Bridge/permissions hiccup: the releases page is one click away.
    statusEl.textContent = pick(
      'Automatic install was unavailable — opening the downloads page.',
      'تعذّر التثبيت التلقائي — سنفتح صفحة التحميل.'
    );
    fallback();
  } finally {
    updateButton.disabled = false;
  }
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

  const core = tauriCore();
  if (core) {
    core.invoke('check_for_update')
      .then((info) => { if (info) showUpdateBanner(info); })
      .catch(() => { /* Rust will emit the event when a check completes */ });
  }
}
