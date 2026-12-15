/**
 * Web auto-update awareness (v15.18).
 *
 * Two complementary signals, both non-blocking and silent on failure:
 *
 * 1. GitHub Releases — fetch this host's running version from /api/version
 *    and the latest upstream release tag; when upstream is newer, show a
 *    dismissible banner linking to the release page (self-hosted installs
 *    update by pulling/deploying the new version, then the banner clears
 *    because /api/version catches up).
 * 2. Service worker — the shell SW calls skipWaiting on install, so a new
 *    SW takes control mid-session; we then offer a one-click reload so the
 *    new shell actually applies to the open tab.
 *
 * The desktop app is skipped here: app-update.js already handles it with
 * the native installer flow.
 */

import { getLanguage } from './i18n.js';
import { inDesktopApp } from './app-prompt.js';

const RELEASES_URL = 'https://github.com/mouadkennedy2001/hush/releases/latest';
const GITHUB_LATEST_URL = 'https://api.github.com/repos/mouadkennedy2001/hush/releases/latest';
const CHECK_CACHE_KEY = 'hush:webUpdateCheck';
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const DISMISSED_PREFIX = 'hush:updateDismissed:';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

export function parseVersion(value) {
  const parts = String(value || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  if (!parts.length || parts.some((part) => !Number.isFinite(part))) return null;
  while (parts.length < 3) parts.push(0);
  return parts;
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function storageGet(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}

function storageSet(storage, key, value) {
  try { storage.setItem(key, value); } catch { /* storage unavailable */ }
}

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function showWebUpdateBanner({ title, desc, actionLabel, actionHref, onAction, dismissKey }) {
  if (document.querySelector('.web-update')) return;
  if (dismissKey && storageGet(localStorage, DISMISSED_PREFIX + dismissKey) === '1') return;

  const banner = el('div', 'app-prompt web-update');
  banner.setAttribute('role', 'complementary');

  const textWrap = el('div', 'app-prompt-text');
  textWrap.append(el('strong', 'app-prompt-title', title));
  textWrap.append(el('span', 'app-prompt-desc', desc));
  banner.append(textWrap);

  const actions = el('div', 'app-prompt-actions');
  let actionNode;
  if (actionHref) {
    actionNode = el('a', 'app-prompt-open', actionLabel);
    actionNode.href = actionHref;
    actionNode.target = '_blank';
    actionNode.rel = 'noopener noreferrer';
  } else {
    actionNode = el('button', 'app-prompt-open', actionLabel);
    actionNode.type = 'button';
    actionNode.addEventListener('click', () => onAction?.());
  }
  const laterButton = el('button', 'app-prompt-stay', pick('Later', 'لاحقًا'));
  laterButton.type = 'button';
  const dismiss = () => {
    if (dismissKey) storageSet(localStorage, DISMISSED_PREFIX + dismissKey, '1');
    banner.remove();
  };
  laterButton.addEventListener('click', dismiss);
  const closeButton = el('button', 'app-prompt-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', pick('Dismiss', 'إغلاق'));
  closeButton.addEventListener('click', dismiss);
  actions.append(actionNode, laterButton, closeButton);
  banner.append(actions);
  document.body.append(banner);
}

async function checkGithubRelease() {
  const cachedRaw = storageGet(sessionStorage, CHECK_CACHE_KEY);
  let cached = null;
  try { cached = cachedRaw ? JSON.parse(cachedRaw) : null; } catch { cached = null; }
  if (cached && cached.latest && Date.now() - Number(cached.at || 0) < CHECK_TTL_MS) {
    return cached.latest;
  }
  const release = await fetchJson(GITHUB_LATEST_URL);
  const latest = release && typeof release.tag_name === 'string' ? release.tag_name.replace(/^v/i, '') : null;
  if (latest) storageSet(sessionStorage, CHECK_CACHE_KEY, JSON.stringify({ at: Date.now(), latest }));
  return latest;
}

async function checkForNewerRelease() {
  const local = await fetchJson('/api/version');
  const current = local && typeof local.version === 'string' ? local.version : null;
  if (!current) return;
  const latest = await checkGithubRelease();
  if (!latest || compareVersions(latest, current) <= 0) return;
  showWebUpdateBanner({
    title: pick(`Hush ${latest} is available`, `Hush ${latest} متاح الآن`),
    desc: pick(
      'This site is running an older version. Open the release page for the newest build.',
      'هذا الموقع يعمل بنسخة أقدم. افتح صفحة الإصدار للحصول على أحدث نسخة.'
    ),
    actionLabel: pick('Open release', 'فتح الإصدار'),
    actionHref: RELEASES_URL,
    dismissKey: latest
  });
}

function watchServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloadOffered = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloadOffered) return;
    reloadOffered = true;
    showWebUpdateBanner({
      title: pick('A new version is ready', 'نسخة جديدة جاهزة'),
      desc: pick('Reload the page to apply the latest Hush shell.', 'أعد تحميل الصفحة لتطبيق أحدث نسخة من Hush.'),
      actionLabel: pick('Reload now', 'إعادة التحميل الآن'),
      onAction: () => window.location.reload()
    });
  });
  // Ask the registration to check for a newer SW right away.
  navigator.serviceWorker.getRegistration()
    .then((registration) => registration?.update())
    .catch(() => { /* offline or unsupported: silent */ });
}

let started = false;

export function initWebUpdate() {
  if (started || typeof window === 'undefined' || !document.body) return;
  started = true;
  try {
    if (inDesktopApp()) return; // desktop updates run through app-update.js
  } catch { /* fall through: web flow still applies */ }
  watchServiceWorker();
  setTimeout(() => { checkForNewerRelease().catch(() => { /* silent */ }); }, 1500);
}

initWebUpdate();
