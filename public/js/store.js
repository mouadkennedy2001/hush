import { initI18n, onLanguageChange, t, getLanguage } from './i18n.js';
import { initTheme } from './theme.js';
import { getDeviceId } from './servers.js';
import { emojiUrl } from './emoji.js';
import { renderProfileAvatar } from './profile-store.js';
import { applyStoreCosmetics } from './store-applied.js';

initI18n();
initTheme();

const COLOR_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const GLOW_RE = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/i;
const GRADIENT_RE = /^(?:linear|radial)-gradient\([#a-z0-9\s.,%()-]+\)$/i;
const ITEM_ID_RE = /^[a-z][a-z0-9-]{2,63}$/;
const SOUND_ID_RE = /^[a-z0-9_]+$/i;

const TYPE_LABELS = {
  'avatar-frame': ['Avatar frames', 'إطارات الأفاتار'],
  banner: ['Banners', 'البنرات'],
  'name-color': ['Name colors', 'ألوان الاسم'],
  theme: ['Themes', 'الثيمات'],
  'emoji-pack': ['Emoji packs', 'حزم الإيموجي'],
  'sound-pack': ['Sound packs', 'حزم الأصوات']
};

const els = {
  grid: document.querySelector('#store-grid'),
  status: document.querySelector('#store-status'),
  loading: document.querySelector('#store-loading'),
  footerNote: document.querySelector('#store-footer-note'),
  banner: document.querySelector('#store-preview-banner'),
  avatar: document.querySelector('#store-preview-avatar'),
  previewName: document.querySelector('#store-preview-name'),
  previewCopy: document.querySelector('#store-preview-copy'),
  nameForm: document.querySelector('#store-name-form'),
  nameInput: document.querySelector('#store-name-input'),
  copyLink: document.querySelector('#store-copy-link'),
  viewProfile: document.querySelector('#store-view-profile'),
  filters: [...document.querySelectorAll('.store-filter')]
};

let catalog = [];
let profile = null;
let activeFilter = 'all';
let busyItemId = '';
let wallet = null;

function safeColor(value) {
  const color = String(value || '').trim();
  return COLOR_RE.test(color) ? color : '';
}

function safeGradient(value) {
  const gradient = String(value || '').trim();
  return GRADIENT_RE.test(gradient) && !/url\s*\(|expression|javascript:/i.test(gradient) ? gradient : '';
}

function itemName(item) {
  const ar = getLanguage() === 'ar';
  return String((ar ? item.nameAr : item.nameEn) || item.nameEn || item.nameAr || item.id || '');
}

function itemDescription(item) {
  const ar = getLanguage() === 'ar';
  return String((ar ? item.descriptionAr : item.descriptionEn) || item.descriptionEn || item.descriptionAr || '');
}

function typeLabel(type) {
  const labels = TYPE_LABELS[type];
  return labels ? labels[getLanguage() === 'ar' ? 1 : 0] : type;
}

function displayName() {
  return String(profile?.displayName || '').trim() || t('store.previewName');
}

function initials(name) {
  const clean = String(name || '').trim();
  return clean ? clean.slice(0, 2).toUpperCase() : '?';
}

function setStatus(message) {
  if (els.status) els.status.textContent = message || '';
}

const ANIMATIONS = new Set(['pulse', 'shine', 'spin', 'float']);
const PATTERNS = new Set(['dots', 'stripes', 'grid', 'sparkle']);
const FONTS = new Set(['bold', 'rounded', 'mono', 'serif']);

function animClasses(payload) {
  const classes = [];
  if (ANIMATIONS.has(String(payload?.animation || ''))) classes.push(`store-anim-${payload.animation}`);
  if (PATTERNS.has(String(payload?.pattern || ''))) classes.push(`store-pattern-${payload.pattern}`);
  if (FONTS.has(String(payload?.font || ''))) classes.push(`font-${payload.font}`);
  return classes.join(' ');
}

function isCoinItem(item) {
  return item?.price === 'coins' && Number(item?.priceCoins) > 0;
}

function publishBalance() {
  const balance = wallet && typeof wallet.balance === 'number' ? wallet.balance : 0;
  document.querySelectorAll('[data-coin-balance]').forEach((node) => {
    node.textContent = String(balance);
  });
  const remaining = document.querySelector('[data-coin-remaining]');
  if (remaining) remaining.textContent = String(wallet?.adRemainingToday ?? 0);
}

async function refreshWallet() {
  try {
    const response = await fetch(`/api/store/${encodeURIComponent(getDeviceId())}/coins/wallet`, { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    wallet = data.wallet || wallet;
    publishBalance();
  } catch { /* balance chip keeps its last value */ }
}

// One-off achievement coins (idempotent on the server).
async function grantAchievement(key) {
  try {
    const response = await fetch(`/api/store/${encodeURIComponent(getDeviceId())}/coins/achievement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key })
    });
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (data.wallet) { wallet = data.wallet; publishBalance(); }
  } catch { /* achievements are a bonus, never block the action */ }
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'store-request-failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

function profileUrl() {
  return `${window.location.origin}/u/${encodeURIComponent(getDeviceId())}`;
}

function applyPreviewCosmetics() {
  if (!els.banner || !els.avatar || !els.previewName) return;
  const equipped = profile?.equippedItems && typeof profile.equippedItems === 'object' ? profile.equippedItems : {};
  els.banner.style.background = '';
  els.avatar.style.outline = '';
  els.avatar.style.boxShadow = '';
  els.previewName.style.color = '';

  const banner = equipped.banner?.payload?.background;
  if (banner && safeGradient(banner)) els.banner.style.background = safeGradient(banner);

  const frame = equipped['avatar-frame']?.payload || {};
  if (frame.color && safeColor(frame.color)) {
    els.avatar.style.outline = `2px solid ${safeColor(frame.color)}`;
    els.avatar.style.outlineOffset = '2px';
    if (frame.glow && GLOW_RE.test(String(frame.glow).trim())) {
      els.avatar.style.boxShadow = `0 0 0 4px ${String(frame.glow).trim()}`;
    }
  }

  const nameColor = equipped['name-color']?.payload?.color;
  if (nameColor && safeColor(nameColor)) els.previewName.style.color = safeColor(nameColor);
  els.previewName.className = `store-preview-name ${animClasses(equipped['name-color']?.payload || {})}`.trim();
  els.avatar.className = `store-preview-avatar ${animClasses(equipped['avatar-frame']?.payload || {})}`.trim();

  els.previewName.textContent = displayName();
  renderProfileAvatar(els.avatar, profile?.pictureUrl || '', initials(displayName()));
  if (els.previewCopy) els.previewCopy.textContent = t('store.profileIntro');
  if (els.viewProfile) els.viewProfile.href = profileUrl();
}

function playSound(soundId) {
  if (!SOUND_ID_RE.test(String(soundId || ''))) return;
  const audio = new Audio(`/sounds/${encodeURIComponent(soundId)}.wav`);
  audio.play().catch(() => {});
}

function buildPreview(item, previewName) {
  const wrap = document.createElement('div');
  wrap.className = 'store-card-preview';
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};

  if (item.type === 'avatar-frame') {
    const sample = document.createElement('span');
    sample.className = `store-preview-avatar-sample ${animClasses(payload)}`.trim();
    sample.textContent = initials(previewName);
    if (payload.color && safeColor(payload.color)) {
      sample.style.outline = `3px solid ${safeColor(payload.color)}`;
      sample.style.outlineOffset = '2px';
    }
    if (payload.glow && GLOW_RE.test(String(payload.glow).trim())) {
      sample.style.boxShadow = `0 0 0 5px ${String(payload.glow).trim()}`;
    }
    wrap.append(sample);
    return wrap;
  }

  if (item.type === 'banner') {
    const sample = document.createElement('div');
    sample.className = 'store-preview-banner-sample';
    if (payload.background && safeGradient(payload.background)) sample.style.background = safeGradient(payload.background);
    wrap.append(sample);
    return wrap;
  }

  if (item.type === 'name-color') {
    const sample = document.createElement('span');
    sample.className = `store-preview-name-sample ${animClasses(payload)}`.trim();
    sample.textContent = previewName;
    if (payload.color && safeColor(payload.color)) sample.style.color = safeColor(payload.color);
    wrap.append(sample);
    return wrap;
  }

  if (item.type === 'theme') {
    const sample = document.createElement('div');
    sample.className = 'store-preview-theme-sample';
    sample.textContent = previewName;
    if (payload.accent && safeColor(payload.accent)) sample.style.setProperty('--store-preview-accent', safeColor(payload.accent));
    if (payload.wash && safeColor(payload.wash)) sample.style.setProperty('--store-preview-wash', safeColor(payload.wash));
    wrap.append(sample);
    return wrap;
  }

  if (item.type === 'emoji-pack') {
    const row = document.createElement('div');
    row.className = 'store-preview-emoji-row';
    for (const emojiId of (Array.isArray(payload.emojiIds) ? payload.emojiIds : []).slice(0, 8)) {
      if (!/^[a-z0-9_]+$/i.test(String(emojiId || ''))) continue;
      const img = document.createElement('img');
      img.src = emojiUrl(String(emojiId));
      img.alt = '';
      img.loading = 'lazy';
      row.append(img);
    }
    wrap.append(row);
    return wrap;
  }

  if (item.type === 'sound-pack') {
    const row = document.createElement('div');
    row.className = 'store-preview-sound-row';
    for (const soundId of (Array.isArray(payload.soundIds) ? payload.soundIds : []).slice(0, 6)) {
      if (!SOUND_ID_RE.test(String(soundId || ''))) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'store-sound-chip';
      chip.textContent = String(soundId);
      chip.addEventListener('click', () => playSound(String(soundId)));
      row.append(chip);
    }
    wrap.append(row);
    return wrap;
  }

  wrap.textContent = itemName(item);
  return wrap;
}

async function postAction(kind, body) {
  const deviceId = getDeviceId();
  const data = await requestJson(`/api/store/${encodeURIComponent(deviceId)}/${kind}`, {
    method: 'POST',
    body: JSON.stringify(body)
  });
  return data.profile || null;
}

function renderGrid() {
  if (!els.grid) return;
  els.grid.replaceChildren();
  const owned = new Set(Array.isArray(profile?.ownedItemIds) ? profile.ownedItemIds : []);
  const equipped = profile?.equipped && typeof profile.equipped === 'object' ? profile.equipped : {};
  const previewName = displayName();
  const visible = catalog.filter((item) => activeFilter === 'all' || item.type === activeFilter);

  for (const item of visible) {
    if (!ITEM_ID_RE.test(String(item.id || ''))) continue;
    const card = document.createElement('article');
    card.className = 'store-card';

    const head = document.createElement('div');
    head.className = 'store-card-head';
    const titleWrap = document.createElement('div');
    const type = document.createElement('span');
    type.className = 'store-card-type';
    type.textContent = typeLabel(item.type);
    const title = document.createElement('h2');
    title.textContent = itemName(item);
    titleWrap.append(type, title);
    const badge = document.createElement('span');
    badge.className = isCoinItem(item) ? 'store-badge store-badge-coins' : 'store-badge';
    badge.textContent = isCoinItem(item)
      ? t('store.coinsBadge', { coins: Number(item.priceCoins) })
      : t('store.freeBadge');
    head.append(titleWrap, badge);

    const desc = document.createElement('p');
    desc.className = 'store-card-desc';
    desc.textContent = itemDescription(item);

    if (item.designerDeviceId) {
      const creditName = String(item.designerName || '').trim()
        || `${item.designerDeviceId.slice(0, 8)}…`;
      const credit = document.createElement('a');
      credit.className = 'store-designer-credit';
      credit.href = `/u/${encodeURIComponent(item.designerDeviceId)}`;
      credit.textContent = t('store.byDesigner', { name: creditName });
      desc.append(document.createElement('br'), credit);
    }

    const foot = document.createElement('div');
    foot.className = 'store-card-foot';
    const isOwned = owned.has(item.id);
    const isEquipped = equipped[item.type] === item.id;
    const isBusy = busyItemId === item.id;

    const state = document.createElement('span');
    state.className = 'store-owned';
    state.textContent = isEquipped
      ? t('store.applied')
      : isOwned
        ? t('store.owned')
        : isCoinItem(item)
          ? t('store.coinsBadge', { coins: Number(item.priceCoins) })
          : t('store.freeBadge');
    foot.append(state);

    if (!isOwned) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-primary btn-sm';
      button.textContent = isCoinItem(item)
        ? t('store.buyCoins', { coins: Number(item.priceCoins) })
        : t('store.claimFree');
      button.disabled = isBusy;
      button.addEventListener('click', async () => {
        busyItemId = item.id;
        renderGrid();
        try {
          profile = await postAction('claim', { itemId: item.id }) || profile;
          setStatus(isCoinItem(item) ? t('store.claimed') : t('store.claimed'));
          if (isCoinItem(item)) await refreshWallet();
          afterProfileUpdate();
          grantAchievement('first-claim');
        } catch (error) {
          setStatus(error?.message === 'insufficient-coins' ? t('store.insufficient') : t('store.actionFailed'));
          busyItemId = '';
          renderGrid();
        }
      });
      foot.append(button);
    } else {
      const actions = document.createElement('span');
      if (isEquipped) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn btn-quiet btn-sm';
        remove.textContent = t('store.remove');
        remove.disabled = isBusy;
        remove.addEventListener('click', async () => {
          busyItemId = item.id;
          renderGrid();
          try {
            profile = await postAction('equip', { type: item.type, itemId: '' }) || profile;
            setStatus(t('store.removed'));
            afterProfileUpdate();
          } catch {
            setStatus(t('store.actionFailed'));
            busyItemId = '';
            renderGrid();
          }
        });
        actions.append(remove);
      } else {
        const equip = document.createElement('button');
        equip.type = 'button';
        equip.className = 'btn btn-primary btn-sm';
        equip.textContent = t('store.equip');
        equip.disabled = isBusy;
        equip.addEventListener('click', async () => {
          busyItemId = item.id;
          renderGrid();
          try {
            profile = await postAction('equip', { itemId: item.id, type: item.type }) || profile;
            setStatus(t('store.equipped'));
            afterProfileUpdate();
          } catch {
            setStatus(t('store.actionFailed'));
            busyItemId = '';
            renderGrid();
          }
        });
        actions.append(equip);
      }
      foot.append(actions);
    }

    card.append(head, desc, buildPreview(item, previewName), foot);
    els.grid.append(card);
  }
}

function afterProfileUpdate() {
  busyItemId = '';
  if (profile) {
    applyStoreCosmetics(profile);
    if (els.nameInput && document.activeElement !== els.nameInput) {
      els.nameInput.value = String(profile.displayName || '');
    }
  }
  applyPreviewCosmetics();
  renderGrid();
}

async function loadStore() {
  setStatus(t('store.loading'));
  try {
    const deviceId = getDeviceId();
    const [catalogData, userData] = await Promise.all([
      requestJson('/api/store/catalog'),
      requestJson(`/api/store/${encodeURIComponent(deviceId)}`)
    ]);
    catalog = Array.isArray(catalogData.items) ? catalogData.items : [];
    profile = userData.profile || null;
    refreshWallet();
    if (els.footerNote) els.footerNote.textContent = '';
    if (els.nameInput) els.nameInput.value = String(profile?.displayName || '');
    afterProfileUpdate();
    setStatus('');
  } catch {
    if (els.grid) {
      els.grid.replaceChildren();
      const message = document.createElement('p');
      message.textContent = t('store.loadFailed');
      els.grid.append(message);
    }
    setStatus(t('store.loadFailed'));
  }
}

for (const button of els.filters) {
  button.addEventListener('click', () => {
    activeFilter = button.dataset.filter || 'all';
    for (const entry of els.filters) {
      entry.setAttribute('aria-pressed', String(entry === button));
    }
    renderGrid();
  });
}

els.nameForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const displayNameValue = String(els.nameInput?.value || '').trim().slice(0, 32);
  try {
    profile = await postAction('profile', { displayName: displayNameValue }) || profile;
    setStatus(t('store.profileSaved'));
    afterProfileUpdate();
    if (displayNameValue) grantAchievement('first-profile');
  } catch {
    setStatus(t('store.actionFailed'));
  }
});

els.copyLink?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(profileUrl());
    setStatus(t('store.linkCopied'));
  } catch {
    window.prompt('Copy profile link', profileUrl());
  }
});

window.addEventListener('hush:coins-changed', (event) => {
  const balance = event.detail?.balance;
  if (typeof balance === 'number') {
    wallet = { ...(wallet || {}), balance };
    publishBalance();
    refreshWallet();
  }
});

onLanguageChange(() => {
  document.title = t('meta.storeTitle');
  if (els.nameInput) els.nameInput.placeholder = t('store.previewName');
  afterProfileUpdate();
});

loadStore();
