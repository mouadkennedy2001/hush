import { initI18n, onLanguageChange, t } from './i18n.js';
import { initTheme } from './theme.js';
import { startPing } from './ping.js';
import { initChangelog } from './changelog.js';
import { initLibraries } from './libraries-log.js';
import { initFeedback } from './feedback.js';
import { CUSTOM_EMOJIS, customEmojiImage } from './emoji.js';
import { fetchServers, createServer, serverIconUrl, serverUrl, inviteUrl, lookupInvite, uploadServerIcon, getDeviceId } from './servers.js';
import { animateDiceRoll, isValidRoomPassword } from './dice-password.js';
import { initOnboarding } from './onboarding.js';
import { initServerFailover } from './server-failover.js';
import { initDesktopDownload } from './desktop-download.js';
import { hideAppAcquisitionSurfaces } from './app-prompt.js';
import { initAppUpdate } from './app-update.js';
import { initNavMore } from './nav-more.js';
import { initAppDownloadMenu } from './app-download.js';
import { initAccounts } from './accounts.js';
import { initSecretVault } from './secret-vault.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const toastRegion = $('#landing-toasts');
const landingError = $('#landing-error');
const joinDialog = $('#join-dialog');
const joinForm = $('#join-code-form');
const joinInput = $('#join-code-input');
const joinError = $('#join-dialog-error');
const description = $('meta[name="description"]');

initI18n();
initTheme();
startPing();
initChangelog();
initLibraries();
initFeedback();
initOnboarding('landing');
initServerFailover();
hideAppAcquisitionSurfaces();
initDesktopDownload();
initAppUpdate();
initNavMore();
// Optional v15.12 header features: never let them abort the rest of
// this module (the 15.12.0 `document.dataset` slip did exactly that,
// leaving every button below unwired — fixed at the source in
// app-download.js and guarded here so it can never recur).
try { initAppDownloadMenu(); } catch { /* download menu is optional */ }
try { initAccounts(); } catch { /* account button is optional */ }
applyPageMeta();

// Installed-PWA protocol handler: hush://r/CODE and hush://s/ID?invite=…
// arrive here as ?app-link=<decoded url> (see manifest protocol_handlers).
(function followAppLink() {
  const raw = new URLSearchParams(window.location.search).get('app-link');
  if (!raw) return;
  let target = '';
  try {
    const parsed = new URL(raw);
    if (/^\/(r|s)\/[A-Za-z0-9_-]+/.test(parsed.pathname)) {
      target = parsed.pathname + parsed.search + parsed.hash;
    }
  } catch { /* not a URL we produced; ignore */ }
  if (target && target !== window.location.pathname) window.location.replace(target);
})();
onLanguageChange(applyPageMeta);

function applyPageMeta() {
  document.title = t('meta.landingTitle');
  if (description) description.setAttribute('content', t('meta.landingDescription'));
}

// v15.24 review: poll guards — overlapping ticks on a hung connection used
// to pile up unbounded in-flight fetches. One at a time + a hard timeout.
let statsInFlight = false;
async function refreshStats() {
  if (statsInFlight) return;
  statsInFlight = true;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(8000) : undefined;
    const response = await fetch('/api/health', { cache: 'no-store', signal });
    if (!response.ok) return;
    const data = await response.json();
    const rooms = document.querySelector('[data-rooms-online]');
    if (rooms) rooms.textContent = String(data.rooms ?? 0);
    const uptime = document.querySelector('[data-uptime]');
    if (uptime && Number.isFinite(data.uptime)) {
      const minutes = Math.floor(data.uptime / 60);
      uptime.textContent = minutes >= 60
        ? `${Math.floor(minutes / 60)}h ${minutes % 60}m`
        : `${minutes}m`;
    }
  } catch {
    // Stats are decorative; ignore failures.
  } finally {
    statsInFlight = false;
  }
}

refreshStats();
setInterval(refreshStats, 10000);

/* ---------------- Servers ---------------- */

const serverGrid = $('#server-grid');
const serverEmpty = $('#server-empty');
const serverDialog = $('#server-dialog');
const serverForm = $('#server-form');
const serverNameInput = $('#server-name-input');
const serverIconPicker = $('#server-icon-picker');
const serverDialogError = $('#server-dialog-error');
const serverImageInput = $('#server-image-input');
const serverImagePreview = $('#server-image-preview');
let selectedIcon = 'star';
let selectedServerImage = null;
serverImageInput?.addEventListener('change', () => {
  const file = serverImageInput.files?.[0] || null;
  selectedServerImage = file;
  if (file && serverImagePreview) {
    // v15.23 review: revoke the previous preview URL (repeated picks leaked one per change).
    if (serverImagePreview.src?.startsWith('blob:')) { try { URL.revokeObjectURL(serverImagePreview.src); } catch { /* ignore */ } }
    serverImagePreview.src = URL.createObjectURL(file);
    serverImagePreview.hidden = false;
  }
  else if (serverImagePreview) serverImagePreview.hidden = true;
});

function renderServers(servers, query = '') {
  if (!serverGrid) return;
  serverGrid.replaceChildren();
  // Only servers the visitor added (created or joined) are shown here.
  // On the API side, those are exactly the summaries carrying an invite code
  // for this device — strangers' servers (inviteCode null) never render.
  const mine = (servers || []).filter((s) => s.inviteCode || s.isOwner);
  const q = String(query ?? '').trim().toLowerCase();
  const visible = q
    ? mine.filter((s) => s.name.toLowerCase().includes(q) || String(s.description ?? '').toLowerCase().includes(q))
    : mine;
  if (!visible.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.id = 'server-empty';
    p.textContent = servers?.length && !mine.length ? t('server.onlyMyServers') : t('server.empty');
    serverGrid.append(p);
    return;
  }
  for (const server of visible) {
    const card = document.createElement('article');
    card.className = 'server-card';
    const icon = document.createElement('img');
    icon.src = serverIconUrl(server);
    icon.alt = server.iconEmojiId ? `:${server.iconEmojiId}:` : '';
    icon.className = 'custom-emoji server-card-icon';
    icon.width = 44; icon.height = 44;
    const body = document.createElement('div');
    body.className = 'server-card-body';
    const title = document.createElement('h3');
    title.textContent = server.name;
    const meta = document.createElement('p');
    meta.className = 'muted';
    meta.textContent = t('server.members', { count: server.memberCount ?? 1 }) + ' · ' + (server.channels?.length ?? 0) + ' ' + t('server.channels');
    body.append(title, meta);
    if (server.description) {
      const desc = document.createElement('p');
      desc.className = 'server-description';
      desc.textContent = server.description;
      body.append(desc);
    }
    if (server.e2ee?.enabled) {
      const lock = document.createElement('span');
      lock.className = 'host-badge e2ee-badge';
      lock.textContent = t('server.e2eeBadge');
      body.append(lock);
    }
    if (server.isOwner) {
      const mine = document.createElement('span');
      mine.className = 'host-badge';
      mine.textContent = t('server.myServer');
      body.append(mine);
    }
    card.append(icon, body);
    const open = document.createElement('a');
    open.className = 'btn btn-primary btn-sm';
    open.href = serverUrl(server);
    open.textContent = t('server.open');
    card.append(open);
    const copy = document.createElement('button');
    copy.className = 'btn btn-quiet btn-sm';
    copy.type = 'button';
    copy.textContent = t('server.copyInvite');
    copy.title = t('server.copyInvite');
    copy.addEventListener('click', async () => {
      try { await initSecretVault(); await navigator.clipboard.writeText(inviteUrl(server)); toast(t('toast.inviteCopied')); }
      catch { toast(t('toast.copyFailed'), 4200); }
    });
    card.append(copy);
    serverGrid.append(card);
  }
}

let serversInFlight = false;
async function refreshServers() {
  if (serversInFlight) return;
  serversInFlight = true;
  try {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(10000) : undefined;
    renderServers(await fetchServers(signal), $('#server-search-input')?.value ?? '');
  } catch {
    if (serverEmpty) serverEmpty.textContent = t('server.empty');
  } finally {
    serversInFlight = false;
  }
}

refreshServers();
setInterval(refreshServers, 15000);
let serverSearchTimer = null;
$('#server-search-input')?.addEventListener('input', () => {
  clearTimeout(serverSearchTimer);
  serverSearchTimer = setTimeout(async () => {
    try { renderServers(await fetchServers(), $('#server-search-input').value); }
    catch { /* keep previous list */ }
  }, 220);
});

if (serverIconPicker) {
  for (const emoji of CUSTOM_EMOJIS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'server-icon-choice';
    btn.dataset.icon = emoji.id;
    btn.title = `:${emoji.id}:`;
    btn.setAttribute('aria-label', `:${emoji.id}:`);
    btn.append(customEmojiImage(emoji.id, 'custom-emoji custom-emoji-sm'));
    if (emoji.id === selectedIcon) btn.classList.add('is-selected');
    btn.addEventListener('click', () => {
      selectedIcon = emoji.id;
      serverIconPicker.querySelectorAll('.server-icon-choice').forEach((b) => b.classList.toggle('is-selected', b === btn));
    });
    serverIconPicker.append(btn);
  }
}

function openServerDialog() {
  if (!serverDialog) return;
  if (serverDialogError) serverDialogError.hidden = true;
  if (typeof serverDialog.showModal === 'function') serverDialog.showModal();
  else serverDialog.setAttribute('open', '');
  setTimeout(() => serverNameInput?.focus(), 40);
}

function closeServerDialog() {
  if (!serverDialog) return;
  if (typeof serverDialog.close === 'function') serverDialog.close();
  else serverDialog.removeAttribute('open');
}

document.querySelectorAll('[data-open-server]').forEach((b) => b.addEventListener('click', openServerDialog));
document.querySelectorAll('[data-close-server]').forEach((b) => b.addEventListener('click', closeServerDialog));
if (serverDialog) serverDialog.addEventListener('click', (e) => { if (e.target === serverDialog) closeServerDialog(); });

if (serverForm) {
  serverForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = serverNameInput?.value.trim();
    if (!name) { serverNameInput?.focus(); return; }
    if (serverDialogError) serverDialogError.hidden = true;
    try {
      let ownerName = '';
      try { ownerName = localStorage.getItem('hush:name') || ''; } catch {}
      const server = await createServer({ name, iconEmojiId: selectedIcon, ownerName });
      // At-creation image: upload right after the server exists (owner-only).
      if (selectedServerImage && server?.id) {
        try { await uploadServerIcon(server.id, selectedServerImage, getDeviceId()); } catch { /* emoji icon stays */ }
        selectedServerImage = null;
        if (serverImageInput) serverImageInput.value = '';
        if (serverImagePreview) serverImagePreview.hidden = true;
      }
      toast(t('server.created'));
      closeServerDialog();
      window.location.href = serverUrl(server);
    } catch {
      if (serverDialogError) { serverDialogError.textContent = t('server.createFailed'); serverDialogError.hidden = false; }
    }
  });
}

// Join a server with an invite code (from the send-invite link / code).
const inviteForm = $('#invite-form');
const inviteInput = $('#invite-input');
const inviteError = $('#invite-error');
if (inviteForm) {
  inviteForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = inviteInput?.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!code) { inviteInput?.focus(); return; }
    if (inviteError) inviteError.hidden = true;
    const server = await lookupInvite(code);
    if (!server) {
      if (inviteError) { inviteError.textContent = t('server.inviteNotFound'); inviteError.hidden = false; }
      return;
    }
    window.location.href = `/s/${server.id}?invite=${encodeURIComponent(code)}`;
  });
}

function toast(message, timeout = 3200) {
  if (!toastRegion) return;
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  toastRegion.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity 180ms ease';
    setTimeout(() => node.remove(), 200);
  }, timeout);
}

function showLandingError(message) {
  if (!landingError) return;
  landingError.textContent = message;
  landingError.hidden = !message;
  if (message) toast(message, 4200);
}

function normalizeCode(value) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatCode(value) {
  const code = normalizeCode(value);
  if (code.length <= 3) return code;
  return `${code.slice(0, 3)}-${code.slice(3, 12)}`;
}

function navigateToRoom(code) {
  window.location.href = `/r/${code}`;
}

async function createRoom(submitButton) {
  const name = (createNameInput?.value ?? '').trim().slice(0, 60);
  const password = (createPasswordInput?.value ?? '').trim();
  showCreateError('');

  if (password && !isValidRoomPassword(password)) {
    showCreateError(t('error.invalidRoomPassword'));
    createPasswordInput?.focus();
    return;
  }

  if (submitButton) {
    submitButton.disabled = true;
    submitButton.textContent = t('landing.opening');
  }

  try {
    const response = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.code) {
      throw new Error(
        response.status === 429 ? t('landing.rateLimited') : t('landing.createFailed')
      );
    }
    navigateToRoom(data.code);
  } catch (error) {
    if (submitButton) {
      submitButton.disabled = false;
      submitButton.textContent = t('landing.openRoom');
    }
    showCreateError(error.message || t('landing.createFailed'));
  }
}

/* ---------------- Create-room dialog (optional name + password) ---------------- */

const createDialog = $('#create-dialog');
const createForm = $('#create-form');
const createNameInput = $('#create-name-input');
const createPasswordInput = $('#create-password-input');
const createPasswordToggle = $('#create-password-toggle');
const createDiceBtn = $('#create-dice-btn');
const createDialogError = $('#create-dialog-error');
const createSubmit = $('#create-submit');
const createPasswordHint = $('#create-password-hint');

function showCreateError(message) {
  if (!createDialogError) return;
  createDialogError.textContent = message || '';
  createDialogError.hidden = !message;
  if (message) toast(message, 4200);
}

function openCreateDialog() {
  if (!createDialog) return;
  showCreateError('');
  if (createNameInput) createNameInput.value = '';
  if (createPasswordInput) {
    createPasswordInput.value = '';
    createPasswordInput.type = 'password';
  }
  createPasswordToggle?.classList.remove('is-visible');
  renderCreateLabels();
  if (typeof createDialog.showModal === 'function') createDialog.showModal();
  else createDialog.setAttribute('open', '');
  setTimeout(() => createNameInput?.focus(), 40);
}

function closeCreateDialog() {
  if (!createDialog) return;
  if (typeof createDialog.close === 'function') createDialog.close();
  else createDialog.removeAttribute('open');
}

function renderCreateLabels() {
  const title = $('#create-dialog-title');
  if (title) title.textContent = t('landing.createDialogTitle');
  const lead = $('#create-form > .muted');
  if (lead) lead.textContent = t('landing.createDialogLead');
  const nameLabel = $('#create-name-label');
  if (nameLabel) nameLabel.textContent = t('room.nameLabel');
  if (createNameInput) createNameInput.placeholder = t('room.namePlaceholder');
  const passwordLabel = $('#create-password-label');
  if (passwordLabel) passwordLabel.textContent = t('room.passwordLabel');
  if (createPasswordInput) createPasswordInput.placeholder = t('room.passwordPlaceholder');
  if (createPasswordHint) createPasswordHint.textContent = t('room.passwordHintDice');
  if (createSubmit && !createSubmit.disabled) createSubmit.textContent = t('landing.openRoom');
  if (createDiceBtn) {
    createDiceBtn.title = t('room.diceTitle');
    createDiceBtn.setAttribute('aria-label', t('room.diceTitle'));
  }
  if (createPasswordToggle) {
    const show = createPasswordInput && createPasswordInput.type !== 'password';
    createPasswordToggle.title = t(show ? 'password.hide' : 'password.show');
    createPasswordToggle.setAttribute('aria-label', t(show ? 'password.hide' : 'password.show'));
  }
}

$$('[data-create-room]').forEach((button) => {
  button.addEventListener('click', openCreateDialog);
});

$$('[data-close-create]').forEach((button) => {
  button.addEventListener('click', closeCreateDialog);
});

if (createDialog) {
  createDialog.addEventListener('click', (event) => {
    if (event.target === createDialog) closeCreateDialog();
  });
}

if (createForm) {
  createForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void createRoom(createSubmit);
  });
}

if (createPasswordToggle && createPasswordInput) {
  createPasswordToggle.addEventListener('click', () => {
    const show = createPasswordInput.type === 'password';
    createPasswordInput.type = show ? 'text' : 'password';
    createPasswordToggle.classList.toggle('is-visible', show);
    createPasswordToggle.title = t(show ? 'password.hide' : 'password.show');
    createPasswordToggle.setAttribute('aria-label', t(show ? 'password.hide' : 'password.show'));
  });
}

if (createDiceBtn && createPasswordInput) {
  createDiceBtn.addEventListener('click', () => {
    animateDiceRoll(createDiceBtn, createPasswordInput);
  });
}

onLanguageChange(renderCreateLabels);

function openJoinDialog() {
  if (!joinDialog) return;
  if (joinError) joinError.hidden = true;
  if (joinInput) joinInput.value = '';
  if (typeof joinDialog.showModal === 'function') joinDialog.showModal();
  else joinDialog.setAttribute('open', '');
  setTimeout(() => joinInput?.focus(), 40);
}

function closeJoinDialog() {
  if (!joinDialog) return;
  if (typeof joinDialog.close === 'function') joinDialog.close();
  else joinDialog.removeAttribute('open');
}

$$('[data-open-join]').forEach((button) => {
  button.addEventListener('click', openJoinDialog);
});

$$('[data-close-join]').forEach((button) => {
  button.addEventListener('click', closeJoinDialog);
});

if (joinDialog) {
  joinDialog.addEventListener('click', (event) => {
    if (event.target === joinDialog) closeJoinDialog();
  });
}

if (joinInput) {
  joinInput.addEventListener('input', () => {
    const formatted = formatCode(joinInput.value);
    if (joinInput.value !== formatted) joinInput.value = formatted;
    if (joinError) joinError.hidden = true;
  });
}

if (joinForm && joinInput) {
  joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = normalizeCode(joinInput.value);
    if (code.length < 4 || code.length > 12) {
      if (joinError) {
        joinError.textContent = t('landing.codeFormat');
        joinError.hidden = false;
      }
      joinInput.focus();
      return;
    }
    navigateToRoom(code);
  });
}

// Keep the language choice when following an internal link.
document.addEventListener('click', (event) => {
  const link = event.target.closest?.('a[href^="/r/"]');
  if (!link) return;
  const lang = document.documentElement.dataset.lang;
  if (!lang) return;
  try {
    const url = new URL(link.href, window.location.origin);
    if (!url.searchParams.has('lang')) {
      url.searchParams.set('lang', lang);
      link.href = url.pathname + url.search + url.hash;
    }
  } catch {
    // Keep the original link if it cannot be parsed.
  }
});
