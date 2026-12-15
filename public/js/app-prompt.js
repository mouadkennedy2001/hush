/**
 * "Open in the desktop app?" suggestion for room / server-invite links
 * opened in a browser (v15.4.1).
 *
 * Detection is best-effort, as browsers allow:
 * 1. A silent probe loads the hush:// deep link in a hidden iframe. If the
 *    operating system hands it to the Hush desktop app, this window loses
 *    focus / becomes hidden within a few seconds — that is the signal.
 * 2. When that silent probe fails (Chrome blocks protocol launches from
 *    an iframe without a user gesture), we arm a one-shot retry on the
 *    first pointer/key interaction: a real gesture makes the protocol
 *    hand-off succeed, so detection works in gesture-gated browsers too.
 * 3. Clicking any hush:// link on the page (e.g. the invite card's
 *    "Open in desktop app") is watched the same way, and a successful
 *    hand-off is remembered (`hush:appInstalledAt`), so future visits can
 *    show the suggestion immediately.
 *
 * When the app is detected we offer a friendly choice — continue in the
 * website (remembered for a week) or open in the desktop app. When it is
 * not detected, visitors see nothing extra. Inside the desktop app
 * itself (marked with ?desktop=1 by the shell) this never appears.
 */

import { getLanguage } from './i18n.js';

const INSTALLED_KEY = 'hush:appInstalledAt';
const CHOICE_KEY = 'hush:appChoice';
const DISMISSED_KEY = 'hush:appPromptDismissed';
const DESKTOP_FLAG_KEY = 'hush:desktop';
const CHOICE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 3000;
const OPEN_TIMEOUT_MS = 2500;
const RELEASES_URL = 'https://github.com/mouadkennedy2001/hush/releases/latest';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

function readTimestamp(key) {
  try {
    return Number(localStorage.getItem(key) || 0) || 0;
  } catch {
    return 0;
  }
}

function rememberInstalled() {
  try {
    localStorage.setItem(INSTALLED_KEY, String(Date.now()));
  } catch { /* storage unavailable: detection still works this visit */ }
}

function readWebChoice() {
  try {
    const raw = JSON.parse(localStorage.getItem(CHOICE_KEY) || 'null');
    return Boolean(raw && raw.choice === 'web' && Date.now() - Number(raw.at || 0) < CHOICE_TTL_MS);
  } catch {
    return false;
  }
}

function rememberWebChoice() {
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify({ choice: 'web', at: Date.now() }));
  } catch { /* ignore */ }
}

/**
 * True when this page is already running inside the desktop app window.
 * The shell appends ?desktop=1 to room/server URLs; we consume it here
 * (remembered in sessionStorage, stripped from the address bar).
 */
export function inDesktopApp() {
  try {
    if (window.__HUSH_DESKTOP__ === true) return true;
    if (sessionStorage.getItem(DESKTOP_FLAG_KEY) === '1') return true;
    const query = new URLSearchParams(window.location.search);
    if (query.get('desktop') === '1') {
      sessionStorage.setItem(DESKTOP_FLAG_KEY, '1');
      query.delete('desktop');
      const rest = query.toString();
      window.history.replaceState(
        null,
        '',
        window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash
      );
      return true;
    }
  } catch { /* storage/querystring unavailable: treat as a plain visit */ }
  return false;
}

let clicksWatched = false;

/**
 * Remember the app as installed when any hush:// link on the page
 * successfully hands focus to it (invite-card links included).
 */
function watchDeepLinkClicks() {
  if (clicksWatched) return;
  clicksWatched = true;
  document.addEventListener('click', (event) => {
    const anchor = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('a[href^="hush://"]')
      : null;
    if (!anchor) return;
    armFocusDetection(() => rememberInstalled(), PROBE_TIMEOUT_MS);
  }, true);
}

/**
 * Run `onDetected` if the window blur / visibility loss happens within
 * `timeoutMs` — the classic "an external app just took over" signal.
 * Returns a cancel function.
 */
function armFocusDetection(onDetected, timeoutMs) {
  let done = false;
  function cleanup() {
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('visibilitychange', onVisibility);
    clearTimeout(timer);
  }
  function finish(detected) {
    if (done) return;
    done = true;
    cleanup();
    if (detected) onDetected();
  }
  function onBlur() { finish(true); }
  function onVisibility() {
    if (document.visibilityState === 'hidden') finish(true);
  }
  const timer = setTimeout(() => finish(false), timeoutMs);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  return () => finish(false);
}

function probe(deepLink, onDetected, onFailed) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.setAttribute('tabindex', '-1');
  iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;left:-999px;top:-999px;';
  let settled = false;
  const cancel = armFocusDetection(() => {
    if (settled) return;
    settled = true;
    clearTimeout(failTimer);
    iframe.remove();
    onDetected();
  }, PROBE_TIMEOUT_MS);
  const fail = () => {
    if (settled) return;
    settled = true;
    cancel();
    iframe.remove();
    if (typeof onFailed === 'function') onFailed();
  };
  // No focus hand-off before the deadline means "not detected this way"
  // (unknown protocol, or a browser that silently blocked the launch).
  const failTimer = setTimeout(() => fail(), PROBE_TIMEOUT_MS + 250);
  iframe.addEventListener('error', () => fail(), { once: true });
  iframe.addEventListener('load', () => {
    // Some browsers fire load for handled protocols, error for unknown
    // ones; either way the blur watch above is the real detection, so we
    // simply retire the probe frame once it settles and keep watching
    // focus until the timeout.
    setTimeout(() => iframe.remove(), 250);
  }, { once: true });
  iframe.src = deepLink;
  document.body.appendChild(iframe);
  // Never leave the hidden frame (or its watchers) behind.
  setTimeout(() => iframe.remove(), PROBE_TIMEOUT_MS + 500);
}

let interactionRetryArmed = false;

/**
 * Improved detection for gesture-gated browsers (Chrome/Edge/Brave block
 * silent hush:// launches from an iframe). After the silent probe fails,
 * arm a one-shot listener: the visitor's first click or key press counts
 * as the user gesture browsers require, so we retry the probe once and
 * the OS can hand off to the installed app (blur = detected).
 */
export function armInteractionRetry(deepLink, onDetected) {
  if (interactionRetryArmed) return;
  interactionRetryArmed = true;
  function cleanup() {
    document.removeEventListener('pointerdown', onInteract, true);
    document.removeEventListener('keydown', onInteract, true);
  }
  function onInteract() {
    cleanup();
    probe(deepLink, () => {
      rememberInstalled();
      if (typeof onDetected === 'function') onDetected();
    }, () => { interactionRetryArmed = false; });
  }
  document.addEventListener('pointerdown', onInteract, true);
  document.addEventListener('keydown', onInteract, true);
  // Stop listening after a minute of no interaction so a stale page
  // cannot surprise the visitor much later.
  setTimeout(() => {
    cleanup();
    interactionRetryArmed = false;
  }, 60_000);
}

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function showBanner(deepLink) {
  if (document.querySelector('.app-prompt')) return;
  try {
    if (sessionStorage.getItem(DISMISSED_KEY) === '1') return;
  } catch { /* session storage unavailable */ }
  if (readWebChoice()) return;

  const banner = el('div', 'app-prompt');
  banner.setAttribute('role', 'complementary');

  const textWrap = el('div', 'app-prompt-text');
  textWrap.appendChild(el('strong', 'app-prompt-title',
    pick('You have the Hush desktop app', 'لديك تطبيق Hush لسطح المكتب')));
  textWrap.appendChild(el('span', 'app-prompt-desc',
    pick('Open this conversation in the light native app, or keep chatting here in your browser.',
      'افتح هذه المحادثة في التطبيق الأصلي الخفيف، أو تابع الدردشة هنا في المتصفح.')));
  banner.appendChild(textWrap);

  const actions = el('div', 'app-prompt-actions');
  const note = el('p', 'app-prompt-note');
  note.hidden = true;

  const openButton = el('button', 'app-prompt-open', pick('Open in desktop app', 'افتح في التطبيق'));
  openButton.type = 'button';
  openButton.addEventListener('click', () => {
    let opened = false;
    const cancel = armFocusDetection(() => {
      opened = true;
      rememberInstalled();
      banner.remove();
    }, OPEN_TIMEOUT_MS);
    window.location.assign(deepLink);
    setTimeout(() => {
      cancel();
      if (opened || !banner.isConnected) return;
      note.textContent = '';
      note.appendChild(document.createTextNode(
        pick('We could not open the app. Is Hush installed on this device? ',
          'لم نتمكن من فتح التطبيق. هل Hush مثبّت على هذا الجهاز؟ ')));
      const link = el('a', 'app-prompt-download', pick('Download Hush for desktop', 'حمّل Hush لسطح المكتب'));
      link.href = RELEASES_URL;
      link.target = '_blank';
      link.rel = 'noopener';
      note.appendChild(link);
      note.hidden = false;
    }, OPEN_TIMEOUT_MS);
  });

  const stayButton = el('button', 'app-prompt-stay', pick('Continue in website', 'المتابعة في الموقع'));
  stayButton.type = 'button';
  stayButton.addEventListener('click', () => {
    rememberWebChoice();
    banner.remove();
  });

  const closeButton = el('button', 'app-prompt-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', pick('Dismiss', 'إغلاق'));
  closeButton.addEventListener('click', () => {
    try {
      sessionStorage.setItem(DISMISSED_KEY, '1');
    } catch { /* ignore */ }
    banner.remove();
  });

  actions.append(openButton, stayButton, closeButton);
  banner.append(actions, note);
  document.body.appendChild(banner);
}

/**
 * Remove app-acquisition surfaces when the page is already running
 * inside the desktop app (v15.28): download/install/open-app controls
 * are pointless there. Browser visits keep every surface, and the
 * in-app updater (app-update.js) is deliberately untouched.
 */
export function hideAppAcquisitionSurfaces(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  if (!inDesktopApp()) return false;
  root.querySelectorAll(
    '[data-hide-in-app], [data-bar-action="download"], [data-pwa-install], [data-desktop-download], [data-app-download]'
  ).forEach((node) => node.remove());
  return true;
}

/**
 * Entry point for room and server pages. `deepLink` is the hush:// URL
 * for the current conversation (built from the address bar by callers).
 */
export function initAppPrompt(deepLink) {
  if (!deepLink || !/^hush:\/\//i.test(deepLink)) return;
  if (!document.body) return;
  if (inDesktopApp()) return;
  try {
    if (sessionStorage.getItem(DISMISSED_KEY) === '1') return;
  } catch { /* ignore */ }
  if (readWebChoice()) return;

  watchDeepLinkClicks();

  if (readTimestamp(INSTALLED_KEY) > 0) {
    showBanner(deepLink);
    return;
  }
  probe(deepLink, () => {
    rememberInstalled();
    showBanner(deepLink);
  }, () => armInteractionRetry(deepLink, () => showBanner(deepLink)));
}
