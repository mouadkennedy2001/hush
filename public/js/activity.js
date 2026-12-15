/**
 * "Playing now" activity (Discord-style game presence).
 *
 * Two reporters, one shape ({ name, platform, source, startedAt }):
 *  - detected: the desktop app (Tauri `get_running_games`) polls the OS for
 *    running games; this module polls Tauri every 20s and broadcasts the
 *    result over the existing socket (`activity:update`).
 *  - manual:   the user picks a game from the curated list (or types one)
 *    in the Playing-status settings card.
 *
 * Sharing modes (localStorage `hush:activity`):
 *  - auto:   broadcast the detected game; fall back to the manual game when
 *            nothing is detected.
 *  - manual: broadcast only the manual game (detection is ignored).
 *  - hidden: broadcast nothing (the full-stop privacy switch).
 *
 * Broadcast is available ONLY inside the desktop app. In a plain browser
 * this module still renders other members' activities and the "show in…"
 * view preferences, but it never sends an activity.
 *
 * View preferences (`show.members/voice/chat/profile`) are viewer-side:
 * they only control what THIS client renders, never what others send.
 */

import { t } from './i18n.js';
import { cleanSteamAppId, knownSteamAppId, lookupSteamAppId, enhanceActivityElement } from './game-art.js';
import { inDesktopApp } from './app-prompt.js';
import { tauriInvoke, waitForInvoke } from './app-update.js';

const ACTIVITY_KEY = 'hush:activity';
const POLL_MS = 20_000;

export const ACTIVITY_PLATFORMS = ['pc', 'steam', 'xbox', 'playstation', 'nintendo', 'other'];
export const ACTIVITY_AREAS = ['members', 'voice', 'chat', 'profile'];

// Curated manual picker list — popular cross-platform titles. The desktop
// detector has its own (larger) process database; this list only powers the
// manual dropdown.
export const CURATED_GAMES = [
  { name: 'Minecraft', platform: 'pc' },
  { name: 'Fortnite', platform: 'pc' },
  { name: 'Valorant', platform: 'pc' },
  { name: 'League of Legends', platform: 'pc' },
  { name: 'Counter-Strike 2', platform: 'steam' },
  { name: 'Grand Theft Auto V', platform: 'steam' },
  { name: 'Roblox', platform: 'pc' },
  { name: 'Apex Legends', platform: 'steam' },
  { name: 'Call of Duty', platform: 'pc' },
  { name: 'EA Sports FC 26', platform: 'pc' },
  { name: 'Rocket League', platform: 'pc' },
  { name: 'Overwatch 2', platform: 'steam' },
  { name: 'Destiny 2', platform: 'steam' },
  { name: 'Rainbow Six Siege', platform: 'steam' },
  { name: 'Elden Ring', platform: 'steam' },
  { name: "Baldur's Gate 3", platform: 'steam' },
  { name: 'Helldivers 2', platform: 'steam' },
  { name: 'Palworld', platform: 'steam' },
  { name: 'Rust', platform: 'steam' },
  { name: 'Dead by Daylight', platform: 'steam' },
  { name: 'Genshin Impact', platform: 'pc' },
  { name: 'Honkai: Star Rail', platform: 'pc' },
  { name: 'The Sims 4', platform: 'pc' },
  { name: 'Terraria', platform: 'steam' },
  { name: 'Stardew Valley', platform: 'steam' },
  { name: 'Portal 2', platform: 'steam' },
  { name: 'Dota 2', platform: 'steam' },
  { name: 'Team Fortress 2', platform: 'steam' },
  { name: 'PUBG: Battlegrounds', platform: 'steam' },
  { name: 'FIFA 23', platform: 'pc' },
  { name: 'Tekken 8', platform: 'steam' },
  { name: 'Street Fighter 6', platform: 'steam' },
  { name: 'God of War Ragnarök', platform: 'playstation' },
  { name: 'Spider-Man 2', platform: 'playstation' },
  { name: 'Gran Turismo 7', platform: 'playstation' },
  { name: 'Halo Infinite', platform: 'xbox' },
  { name: 'Forza Horizon 5', platform: 'xbox' },
  { name: 'Gears 5', platform: 'xbox' },
  { name: 'The Legend of Zelda: Tears of the Kingdom', platform: 'nintendo' },
  { name: 'Mario Kart 8 Deluxe', platform: 'nintendo' },
  { name: 'Super Smash Bros. Ultimate', platform: 'nintendo' }
];

/* ---------------- preferences ---------------- */

const DEFAULT_PREFS = {
  mode: 'auto', // 'auto' | 'manual' | 'hidden'
  manual: null, // { name, platform, setAt } | null
  show: { members: true, voice: true, chat: true, profile: true }
};

let prefs = loadPrefs();
let prefsLoaded = false;

function loadPrefs() {
  try {
    const raw = localStorage.getItem(ACTIVITY_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          mode: ['auto', 'manual', 'hidden'].includes(parsed.mode) ? parsed.mode : DEFAULT_PREFS.mode,
          manual: cleanClientActivity(parsed.manual) ? { ...cleanClientActivity(parsed.manual) } : null,
          show: { ...DEFAULT_PREFS.show, ...(parsed.show && typeof parsed.show === 'object' ? parsed.show : {}) }
        };
      }
    }
  } catch { /* defaults */ }
  return structuredCloneSafe(DEFAULT_PREFS);
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

export function getActivityPrefs() {
  if (!prefsLoaded) { prefs = loadPrefs(); prefsLoaded = true; }
  return structuredCloneSafe(prefs);
}

export function saveActivityPrefs(patch = {}) {
  if (!prefsLoaded) { prefs = loadPrefs(); prefsLoaded = true; }
  prefs = {
    ...prefs,
    ...patch,
    show: { ...prefs.show, ...(patch.show || {}) }
  };
  try { localStorage.setItem(ACTIVITY_KEY, JSON.stringify(prefs)); } catch { /* in-memory only */ }
  try { window.dispatchEvent(new CustomEvent('hush:activity:prefs', { detail: getActivityPrefs() })); } catch { /* ignore */ }
  return getActivityPrefs();
}

/** Viewer-side visibility for an area ('members' | 'voice' | 'chat' | 'profile'). */
export function activityVisibleIn(area) {
  return getActivityPrefs().show?.[area] !== false;
}

/* ---------------- activity shape ---------------- */

/** Mirror of the server-side cleaner for rendering untrusted payloads. */
export function cleanClientActivity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = String(raw.name ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
  if (!name || name.includes('://') || name.startsWith('/')) return null;
  const platform = ACTIVITY_PLATFORMS.includes(raw.platform) ? raw.platform : 'other';
  const source = raw.source === 'detected' ? 'detected' : 'manual';
  const startedAt = Number.isFinite(Number(raw.startedAt)) && Number(raw.startedAt) > 0
    ? Math.trunc(Number(raw.startedAt))
    : null;
  const appid = cleanSteamAppId(raw.appid);
  const cleaned = { name, platform, source, startedAt };
  if (appid) cleaned.appid = appid;
  return cleaned;
}

export function activityPlatformLabel(platform) {
  if (!platform || platform === 'other') return '';
  return t(`activity.platform.${platform}`);
}

export function formatDurationMs(ms) {
  const totalMinutes = Math.max(0, Math.round(Number(ms || 0) / 60000));
  if (totalMinutes < 1) return '<1m';
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}

function activityTitle(activity) {
  const platform = activityPlatformLabel(activity.platform);
  return platform
    ? t('activity.playingOn', { name: activity.name, platform })
    : t('activity.playing', { name: activity.name });
}

/* ---------------- render helpers (shared by room.js / server.js) ---------------- */

function gamepadIcon() {
  const span = document.createElement('span');
  span.className = 'activity-chip-icon';
  span.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-gamepad"></use></svg>';
  return span;
}

/** Small inline chip: "Playing Valorant" with a gamepad icon. Returns null when not playing. */
export function createPlayingChip(rawActivity, extraClass = '') {
  const activity = cleanClientActivity(rawActivity);
  if (!activity) return null;
  const chip = document.createElement('span');
  chip.className = `activity-chip ${extraClass}`.trim();
  chip.append(gamepadIcon(), document.createTextNode(activityTitle(activity)));
  const bits = [];
  if (activity.startedAt) bits.push(t('activity.since', { time: new Date(activity.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }));
  if (activity.source === 'manual') bits.push(t('activity.modeManual'));
  chip.title = bits.length ? `${activityTitle(activity)} · ${bits.join(' · ')}` : activityTitle(activity);
  chip.setAttribute('aria-label', chip.title);
  enhanceActivityElement(chip, activity);
  return chip;
}

/** Block line used under a person's name in member/people lists. */
export function createPlayingLine(rawActivity) {
  const activity = cleanClientActivity(rawActivity);
  if (!activity) return null;
  const line = document.createElement('span');
  line.className = 'activity-line';
  line.append(gamepadIcon(), document.createTextNode(activityTitle(activity)));
  enhanceActivityElement(line, activity);
  return line;
}

/* ---------------- outgoing activity (detection + manual + mode) ---------------- */

let getSocketFn = () => null;
let desktop = false;
let invokeFn = null;
let detectedGame = null; // { name, platform } from Tauri, or null
let firstSeenAt = new Map(); // activityKey -> epoch ms (client-side "since")
let lastSentKey = ''; // `${socketId}|${activityKey}` last acked by the server
let pollTimer = null;
let pollInFlight = false;
let initialized = false;

function effectiveActivity(now = Date.now()) {
  const current = getActivityPrefs();
  if (current.mode === 'hidden') return null;

  let candidate = null;
  if (current.mode === 'manual') {
    candidate = current.manual ? { ...current.manual, source: 'manual' } : null;
  } else {
    candidate = detectedGame
      ? { name: detectedGame.name, platform: detectedGame.platform || 'other', source: 'detected', appid: detectedGame.appid || knownSteamAppId(detectedGame.name) }
      : (current.manual ? { ...current.manual, source: 'manual' } : null);
  }
  const cleaned = cleanClientActivity(candidate);
  if (!cleaned) return null;

  // "Playing since": remember when this exact game first became effective.
  const key = `${cleaned.name}|${cleaned.platform}|${cleaned.source}`;
  if (!firstSeenAt.has(key)) firstSeenAt.set(key, cleaned.startedAt && cleaned.source === 'manual' ? cleaned.startedAt : now);
  return { ...cleaned, startedAt: firstSeenAt.get(key) };
}

/** The activity this client should put in room/server join payloads. */
export function getOutgoingActivity() {
  try {
    return effectiveActivity();
  } catch {
    return null;
  }
}

/** Send the effective activity if it changed (or the socket changed). */
function publishActivity(force = false) {
  const socket = getSocketFn?.();
  if (!socket || typeof socket.emit !== 'function') return;
  const activity = effectiveActivity();
  const key = `${activity ? `${activity.name}|${activity.platform}|${activity.source}` : ''}`;
  const sentFor = `${socket.id || ''}|${key}`;
  if (!force && sentFor === lastSentKey) return;
  try {
    socket.emit('activity:update', { activity }, (res) => {
      // Only mark as sent on a server ack; if the socket had not joined a
      // room/server yet, the next poll retries automatically.
      if (res && res.ok) lastSentKey = sentFor;
    });
  } catch { /* socket dropped mid-emit */ }
}

async function pollDetectedGames() {
  if (!desktop) return;
  if (document.hidden) return;
  // v15.23 review: never overlap polls (interval + focus can race a slow
  // invoke and double-publish).
  if (pollInFlight) return;
  pollInFlight = true;
  try {
    try {
      if (!invokeFn) invokeFn = await waitForInvoke(1500);
      if (!invokeFn) return;
      const games = await invokeFn('get_running_games');
      const list = Array.isArray(games) ? games : [];
      const first = list.find((g) => g && typeof g.name === 'string' && g.name.trim());
      detectedGame = first ? cleanClientActivity({ name: first.name, platform: first.platform, source: 'detected' }) : null;
    } catch {
      // Older shell without the command (or ACL): detection stays unavailable,
      // manual mode keeps working.
      detectedGame = null;
    }
    refreshSettingsStatus();
    publishActivity();
  } finally {
    pollInFlight = false;
  }
}

/* ---------------- settings card ---------------- */

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

let settingsRoots = [];

function refreshSettingsStatus() {
  for (const root of settingsRoots) {
    const note = root.querySelector('[data-activity-note]');
    const current = root.querySelector('[data-activity-current]');
    if (note) {
      if (!desktop) note.textContent = t('activity.desktopOnly');
      else if (getActivityPrefs().mode === 'hidden') note.textContent = t('activity.hiddenNote');
      else if (detectedGame) note.textContent = t('activity.detectedNow', { name: detectedGame.name });
      else note.textContent = t('activity.nothingDetected');
    }
    if (current) {
      const outgoing = effectiveActivity();
      current.textContent = outgoing ? activityTitle(outgoing) : '';
      current.hidden = !outgoing;
    }
    for (const button of root.querySelectorAll('[data-activity-mode]')) {
      button.setAttribute('aria-pressed', String(button.dataset.activityMode === getActivityPrefs().mode));
    }
    for (const box of root.querySelectorAll('[data-activity-show]')) {
      box.checked = activityVisibleIn(box.dataset.activityShow);
    }
  }
}

function mountSettings(root) {
  root.replaceChildren();
  const current = getActivityPrefs();

  const title = el('p', 'tools-kicker activity-title', t('activity.title'));
  const note = el('p', 'activity-note', desktop ? t('activity.nothingDetected') : t('activity.desktopOnly'));
  note.dataset.activityNote = '';

  const modeRow = el('div', 'display-row activity-mode-row');
  modeRow.append(el('span', '', t('activity.mode')));
  const segmented = el('div', 'segmented');
  segmented.setAttribute('role', 'group');
  segmented.setAttribute('aria-label', t('activity.mode'));
  for (const mode of ['auto', 'manual', 'hidden']) {
    const button = el('button', '', t(`activity.mode${mode[0].toUpperCase()}${mode.slice(1)}`));
    button.type = 'button';
    button.dataset.activityMode = mode;
    button.setAttribute('aria-pressed', String(current.mode === mode));
    button.addEventListener('click', () => {
      saveActivityPrefs({ mode });
      firstSeenAt.clear();
      refreshSettingsStatus();
      publishActivity(true);
    });
    segmented.append(button);
  }
  modeRow.append(segmented);

  // Manual picker: curated select + custom text + platform select.
  const manualWrap = el('div', 'activity-manual');
  const gameLabel = el('label', 'field activity-field');
  gameLabel.append(el('span', '', t('activity.manualGame')));
  const gameSelect = document.createElement('select');
  gameSelect.dataset.activityGameSelect = '';
  gameSelect.setAttribute('aria-label', t('activity.manualGame'));
  const customOption = el('option', '', t('activity.customGame'));
  customOption.value = '__custom__';
  gameSelect.append(customOption);
  for (const game of CURATED_GAMES) {
    const option = document.createElement('option');
    option.value = `${game.name}|${game.platform}`;
    option.textContent = game.name;
    option.dataset.platform = game.platform;
    gameSelect.append(option);
  }

  const customInput = document.createElement('input');
  customInput.type = 'text';
  customInput.maxLength = 64;
  customInput.dataset.activityCustom = '';
  customInput.placeholder = t('activity.customGame');
  customInput.setAttribute('aria-label', t('activity.customGame'));
  customInput.dir = 'auto';
  customInput.hidden = true;

  const platformSelect = document.createElement('select');
  platformSelect.dataset.activityPlatform = '';
  platformSelect.setAttribute('aria-label', t('activity.platform'));
  for (const platform of ACTIVITY_PLATFORMS) {
    const option = document.createElement('option');
    option.value = platform;
    option.textContent = t(`activity.platform.${platform}`);
    platformSelect.append(option);
  }

  // Restore the saved manual choice into the controls.
  if (current.manual) {
    const savedValue = `${current.manual.name}|${current.manual.platform}`;
    const match = [...gameSelect.options].find((o) => o.value === savedValue);
    if (match) {
      gameSelect.value = savedValue;
    } else {
      gameSelect.value = '__custom__';
      customInput.value = current.manual.name;
      customInput.hidden = false;
    }
    platformSelect.value = current.manual.platform;
  }

  gameSelect.addEventListener('change', () => {
    const isCustom = gameSelect.value === '__custom__';
    customInput.hidden = !isCustom;
    if (!isCustom) {
      const picked = gameSelect.selectedOptions[0];
      if (picked?.dataset.platform) platformSelect.value = picked.dataset.platform;
    } else {
      customInput.focus();
    }
  });

  const applyButton = el('button', 'btn btn-quiet btn-sm activity-apply', t('activity.setManual'));
  applyButton.type = 'button';
  applyButton.addEventListener('click', () => {
    const isCustom = gameSelect.value === '__custom__';
    const name = isCustom ? customInput.value.trim() : gameSelect.value.split('|')[0];
    const cleaned = cleanClientActivity({ name, platform: platformSelect.value, source: 'manual', startedAt: Date.now() });
    if (!cleaned) return;
    const knownAppId = knownSteamAppId(cleaned);
    if (knownAppId) cleaned.appid = knownAppId;
    saveActivityPrefs({ mode: 'manual', manual: { ...cleaned, setAt: Date.now() } });
    if (!knownAppId) {
      // One-off store lookup for custom names so artwork/counter can attach.
      void lookupSteamAppId(cleaned.name).then((appid) => {
        if (!appid) return;
        const prefsNow = getActivityPrefs();
        if (prefsNow.manual?.name === cleaned.name) {
          saveActivityPrefs({ manual: { ...prefsNow.manual, appid } });
          publishActivity(true);
        }
      }).catch(() => {});
    }
    // A fresh manual choice restarts the "since" clock.
    firstSeenAt.delete(`${cleaned.name}|${cleaned.platform}|manual`);
    refreshSettingsStatus();
    publishActivity(true);
  });

  const clearButton = el('button', 'btn btn-quiet btn-sm activity-clear', t('activity.clearManual'));
  clearButton.type = 'button';
  clearButton.addEventListener('click', () => {
    saveActivityPrefs({ manual: null });
    firstSeenAt.clear();
    refreshSettingsStatus();
    publishActivity(true);
  });

  gameLabel.append(gameSelect, customInput);
  const platformLabel = el('label', 'field activity-field');
  platformLabel.append(el('span', '', t('activity.platform')), platformSelect);
  manualWrap.append(gameLabel, platformLabel, applyButton, clearButton);

  // Viewer-side visibility toggles.
  const showWrap = el('div', 'activity-show');
  showWrap.append(el('p', 'activity-show-title', t('activity.showWhere')));
  for (const area of ACTIVITY_AREAS) {
    const label = el('label', 'activity-show-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.activityShow = area;
    box.checked = activityVisibleIn(area);
    box.addEventListener('change', () => {
      saveActivityPrefs({ show: { [area]: box.checked } });
    });
    label.append(box, document.createTextNode(t(`activity.area.${area}`)));
    showWrap.append(label);
  }

  const currentLine = el('p', 'activity-current');
  currentLine.dataset.activityCurrent = '';
  currentLine.hidden = true;

  root.append(title, note, modeRow, manualWrap, showWrap, currentLine);

  if (!desktop) {
    // Broadcast controls are app-only; viewing preferences stay usable.
    for (const node of root.querySelectorAll('button[data-activity-mode], .activity-manual select, .activity-manual input, .activity-manual button')) {
      node.disabled = true;
    }
  }
  refreshSettingsStatus();
}

/* ---------------- init ---------------- */

/**
 * @param {{ getSocket?: () => object|null }} options
 * getSocket returns the page's current socket (room.js/server.js both keep
 * it on their state object), so reconnects are picked up automatically.
 */
export function initActivity(options = {}) {
  if (typeof options.getSocket === 'function') getSocketFn = options.getSocket;
  desktop = inDesktopApp();

  for (const root of document.querySelectorAll('[data-activity-settings]')) {
    settingsRoots.push(root);
    mountSettings(root);
  }

  if (initialized) return;
  initialized = true;

  // Rebuild translated strings when the language switches (pages re-render
  // their lists; the settings card is ours to rebuild).
  window.addEventListener('hush:languagechange', () => {
    for (const root of settingsRoots) mountSettings(root);
    lastSentKey = '';
    publishActivity(true);
  });
  // Prefs changed elsewhere (e.g. another control): republish immediately.
  window.addEventListener('hush:activity:prefs', () => {
    publishActivity();
    refreshSettingsStatus();
  });
  window.addEventListener('focus', () => { pollDetectedGames(); });

  if (desktop) {
    pollDetectedGames();
    pollTimer = setInterval(() => { pollDetectedGames(); }, POLL_MS);
    // Not unref'd in browsers; cleared never — the page lives as long as
    // the app window does, which is exactly the presence lifetime.
    void pollTimer;
  }
}
