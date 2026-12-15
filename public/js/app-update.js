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
export function tauriInvoke() {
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

// The recurring "install command" failure (v15.12 root-cause fix): shells
// installed BEFORE the one-shot `install_update` command existed answer
// with "command not found / not allowed by ACL", and a remote (https)
// origin sometimes exposes the IPC bridge a beat late. So we (1) wait
// briefly for the bridge, (2) try the one-shot command, (3) fall back to
// the LEGACY three-step chain those old shells DO understand
// (check_for_update -> download_update -> launch_installer), and only
// then (4) open the installer URL directly. Every step shows the real
// reason, translated once into a human sentence instead of a raw
// Tauri ACL string.
export async function waitForInvoke(timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const invoke = tauriInvoke();
    if (invoke) return invoke;
    if (Date.now() - started >= timeoutMs) return null;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function friendlyError(error) {
  const raw = errorText(error);
  if (/not allowed by acl|not found|unknown command|command .* does not exist|no such command/i.test(raw)) {
    return pick(
      'This installed app version does not support automatic install — opening the installer download instead.',
      'نسخة التطبيق المثبتة لا تدعم التثبيت التلقائي — سنفتح تنزيل المثبت بدلًا من ذلك.'
    );
  }
  if (/no newer|not available|already/i.test(raw)) {
    return pick(
      'No newer version is available right now — opening the latest download page.',
      'لا يوجد إصدار أحدث الآن — سنفتح صفحة أحدث تنزيل.'
    );
  }
  return raw;
}

async function tryLegacyChain(invoke, info) {
  const fresh = await invoke('check_for_update').catch(() => null);
  const target = fresh && fresh.assetUrl ? fresh : info;
  if (!target || !target.assetUrl) throw new Error('update-info-unavailable');
  const path = await invoke('download_update', { url: target.assetUrl, name: target.assetName || 'Hush-setup.exe' });
  await invoke('launch_installer', { path: String(path) });
  return target.version || info?.version || '';
}

async function tryOpenInstallerUrl(invoke, url) {
  if (invoke && /^https:\/\//i.test(url)) {
    try {
      await invoke('open_installer_url', { url });
      return true;
    } catch { /* fall through to the browser */ }
  }
  window.open(url, '_blank', 'noopener');
  return false;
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
  updateButton.disabled = true;
  statusEl.hidden = false;
  statusEl.textContent = pick(
    'Downloading and installing the update… Hush will restart.',
    'جارٍ تنزيل التحديث وتثبيته… سيُعاد تشغيل Hush.'
  );
  const directUrl = info && info.assetUrl ? String(info.assetUrl) : RELEASES_URL;
  const invoke = await waitForInvoke();

  if (invoke) {
    // Strategy 1 (v15.9+ shells): one-shot install inside Rust.
    try {
      await invoke('install_update');
      statusEl.textContent = pick('Installing… Hush will restart.', 'جارٍ التثبيت… سيُعاد تشغيل Hush.');
      return;
    } catch (firstError) {
      statusEl.textContent = `${friendlyError(firstError)} ${pick('Trying the compatible install path…', 'جارٍ تجربة مسار تثبيت متوافق…')}`;
    }
    // Strategy 2 (older shells without install_update): legacy chain.
    try {
      await tryLegacyChain(invoke, info);
      statusEl.textContent = pick('Installing… Hush will restart.', 'جارٍ التثبيت… سيُعاد تشغيل Hush.');
      return;
    } catch (legacyError) {
      statusEl.textContent = `${friendlyError(legacyError)} ${pick('Opening the installer download — run it to finish.', 'سنفتح تنزيل المثبت — شغّله لإكمال التحديث.')}`;
    }
    // Strategy 3: ask Rust to open the asset URL in the system browser.
    await tryOpenInstallerUrl(invoke, directUrl);
    updateButton.disabled = false;
    return;
  }

  // No bridge at all in this window: still never dead-end.
  statusEl.textContent = pick(
    'Automatic install is unavailable in this window — opening the download directly.',
    'التثبيت التلقائي غير متاح في هذه النافذة — سنفتح التنزيل مباشرة.'
  );
  window.open(directUrl, '_blank', 'noopener');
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

  const attach = async () => {
    // Remote (https) pages sometimes expose the bridge a beat late —
    // poll briefly instead of giving up on the very first frame.
    const started = Date.now();
    let tauri = window.__TAURI__;
    while ((!tauri || !tauri.event || typeof tauri.event.listen !== 'function') && Date.now() - started < 5000) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 150));
      tauri = window.__TAURI__;
    }
    if (tauri?.event && typeof tauri.event.listen === 'function' && !listening) {
      listening = true;
      tauri.event.listen('hush:update-available', (event) => {
        showUpdateBanner(event && event.payload ? event.payload : {});
      }).catch(() => { /* event bridge unavailable */ });
    }
    const invoke = await waitForInvoke(1500);
    if (invoke) {
      invoke('check_for_update')
        .then((info) => { if (info) showUpdateBanner(info); })
        .catch(() => { /* Rust will emit the event when a check completes */ });
    }
  };
  attach();
}
