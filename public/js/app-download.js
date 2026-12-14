/**
 * Single "Download app" menu (v15.12).
 *
 * The header used to show two identical download icons side by side —
 * one for the desktop installer, one for the PWA — which read as a
 * duplicate-button bug. Now there is ONE labelled button; tapping it
 * opens a small panel holding the two real choices, each keeping its
 * own wiring (`[data-desktop-download]` resolves the OS installer,
 * `[data-pwa-install]` triggers the browser install prompt and stays
 * hidden until the browser actually offers it).
 */

import { inDesktopApp } from './app-prompt.js';

// Module-level once-flag. (v15.12.0 bug: this used `document.dataset`,
// which is undefined in browsers — Document has no dataset — so the
// init threw and aborted the whole landing module, leaving every
// button unwired. A plain module boolean cannot throw.)
let globalBound = false;

function closeAll(except = null) {
  document.querySelectorAll('[data-app-download]').forEach((wrap) => {
    if (wrap === except) return;
    const button = wrap.querySelector('[data-app-download-btn]');
    const panel = wrap.querySelector('[data-app-download-panel]');
    if (panel) panel.hidden = true;
    button?.setAttribute('aria-expanded', 'false');
    wrap.classList.remove('is-open');
  });
}

export function initAppDownloadMenu() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-app-download]').forEach((wrap) => {
    if (wrap.dataset.appDownloadBound === '1') return;
    wrap.dataset.appDownloadBound = '1';
    // Inside the desktop app there is nothing to download.
    if (inDesktopApp()) {
      wrap.remove();
      return;
    }
    const button = wrap.querySelector('[data-app-download-btn]');
    const panel = wrap.querySelector('[data-app-download-panel]');
    if (!button || !panel) return;
    panel.hidden = true;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = panel.hidden;
      closeAll(wrap);
      panel.hidden = !open;
      wrap.classList.toggle('is-open', open);
      button.setAttribute('aria-expanded', String(open));
    });
    panel.addEventListener('click', (event) => {
      if (event.target.closest?.('[data-desktop-download], [data-pwa-install]')) closeAll();
    });
  });

  if (globalBound) return;
  globalBound = true;
  document.addEventListener('click', (event) => {
    if (!event.target.closest?.('[data-app-download]')) closeAll();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeAll();
  });
}
