import { initI18n, onLanguageChange, t, getLanguage } from './i18n.js';
import { initTheme } from './theme.js';
import { getDeviceId } from './servers.js';
import { getAccountToken } from './accounts.js';
import { ensureDeviceProofToken } from './device-keys.js';
import { emojiUrl } from './emoji.js';
import { renderProfileAvatar } from './profile-store.js';
import { applyStoreCosmetics } from './store-applied.js';
import { showSkeletonCards, clearSkeleton } from './skeleton.js';

initI18n();
initTheme();
document.title = t('meta.storeTitle');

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
  'sound-pack': ['Sound packs', 'حزم الأصوات'],
  badge: ['Badges', 'الشارات']
};

// v15.21 badge rarity tiers (mirrors BADGE_RARITIES in src/store-catalog.js).
const BADGE_RARITY_PERCENT = { common: 60, rare: 25, epic: 10, legendary: 5 };

function badgeRarityId(item) {
  const rarity = String(item?.payload?.rarity || '');
  return rarity in BADGE_RARITY_PERCENT ? rarity : 'common';
}

function rarityLabel(item) {
  const rarity = badgeRarityId(item);
  const key = `store.rarity${rarity[0].toUpperCase()}${rarity.slice(1)}`;
  return t(key);
}

function isBadge(item) {
  return item?.type === 'badge';
}

// Sell-back payout shown in the UI; the server recomputes it from the
// price actually paid in the ledger (50%, always below the price paid).
function badgeSellCoins(item) {
  const paid = Number(item?.priceCoins) || 0;
  return paid > 1 ? Math.max(1, Math.floor(paid / 2)) : 0;
}

function badgeIconNode(item) {
  const icon = String(item?.payload?.icon || '');
  if (/^[a-z0-9_]+$/i.test(icon)) {
    const img = document.createElement('img');
    img.src = emojiUrl(icon);
    img.alt = '';
    img.loading = 'lazy';
    return img;
  }
  const glyph = document.createElement('span');
  glyph.textContent = '\u2605';
  return glyph;
}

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
  filters: [...document.querySelectorAll('.store-filter')],
  confirmDialog: document.querySelector('#store-confirm-dialog'),
  confirmTitle: document.querySelector('#store-confirm-title'),
  confirmBody: document.querySelector('#store-confirm-body'),
  confirmNote: document.querySelector('#store-confirm-note'),
  confirmYes: document.querySelector('#store-confirm-yes'),
  confirmNo: document.querySelector('#store-confirm-no'),
  confirmEarn: document.querySelector('#store-confirm-earn'),
  historyList: document.querySelector('#store-coin-history'),
  historyEmpty: document.querySelector('#store-history-empty'),
  historyReload: document.querySelector('#store-history-reload')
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

// v15.22: keep these in sync with src/store-catalog.js vocabularies.
// v15.27 adds sway/twinkle, rays/stars, outset, condensed/spaced + shadows.
const ANIMATIONS = new Set(['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle']);
const PATTERNS = new Set(['dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars']);
const BORDERS = new Set(['solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset']);
const FONTS = new Set(['bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced']);
const SHADOWS = new Set(['soft', 'hard', 'neon']);

function animClasses(payload) {
  const classes = [];
  if (ANIMATIONS.has(String(payload?.animation || ''))) classes.push(`store-anim-${payload.animation}`);
  if (PATTERNS.has(String(payload?.pattern || ''))) classes.push(`store-pattern-${payload.pattern}`);
  if (BORDERS.has(String(payload?.border || ''))) classes.push(`store-border-${payload.border}`);
  if (FONTS.has(String(payload?.font || ''))) classes.push(`font-${payload.font}`);
  // v15.27: text-shadow preset on the name preview sample.
  if (SHADOWS.has(String(payload?.shadow || ''))) classes.push(`store-shadow-${payload.shadow}`);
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

// v15.26: store writes carry a signed device proof once this device
// has a signing key enrolled (the server only requires it then).
async function storeProofHeaders() {
  try {
    const token = await ensureDeviceProofToken({ accountToken: getAccountToken() });
    return token ? { 'X-Hush-Device-Proof': token } : {};
  } catch {
    return {};
  }
}

// One-off achievement coins (idempotent on the server).
async function grantAchievement(key) {
  try {
    const response = await fetch(`/api/store/${encodeURIComponent(getDeviceId())}/coins/achievement`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await storeProofHeaders()) },
      body: JSON.stringify({ key })
    });
    if (!response.ok) return;
    const data = await response.json().catch(() => ({}));
    if (data.wallet) { wallet = data.wallet; publishBalance(); }
  } catch { /* achievements are a bonus, never block the action */ }
}

async function requestJson(url, options = {}) {
  const { headers: optionHeaders, ...rest } = options;
  const headers = { 'Content-Type': 'application/json', ...(optionHeaders || {}) };
  if (String(rest.method || 'GET').toUpperCase() === 'POST' && String(url).startsWith('/api/store/')) {
    Object.assign(headers, await storeProofHeaders());
  }
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...rest,
    headers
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
  // v15.22: feed the name gradient stops so shine previews render as equipped.
  for (const prop of ['--store-name-color', '--store-name-color2', '--store-name-color3', '--store-name-secondary']) {
    els.previewName.style.removeProperty(prop);
  }
  const namePayload = equipped['name-color']?.payload || {};
  for (const [prop, key] of [['--store-name-color', 'color'], ['--store-name-color2', 'color2'], ['--store-name-color3', 'color3'], ['--store-name-secondary', 'secondary']]) {
    const value = safeColor(namePayload[key]);
    if (value) els.previewName.style.setProperty(prop, value);
  }
  els.previewName.className = `store-preview-name ${animClasses(equipped['name-color']?.payload || {})}`.trim();
  els.avatar.className = `store-preview-avatar ${animClasses(equipped['avatar-frame']?.payload || {})}`.trim();

  els.previewName.textContent = displayName();
  // v15.21: show the equipped badge chip right after the preview name.
  const equippedBadge = equipped.badge;
  if (equippedBadge && typeof equippedBadge === 'object') {
    const chip = document.createElement('span');
    chip.className = 'store-equipped-badge-chip';
    chip.title = rarityLabel(equippedBadge);
    const badgeColor = safeColor(equippedBadge.payload?.color);
    if (badgeColor) chip.style.setProperty('--store-badge-color', badgeColor);
    chip.append(badgeIconNode(equippedBadge), document.createTextNode(rarityLabel(equippedBadge)));
    els.previewName.append(chip);
  }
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
      // v15.22: glow animation blooms in the frame/glow colors.
      sample.style.setProperty('--store-frame-color', safeColor(payload.color));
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
    // v15.22: gradient stops for the shine preview (color2/color3/secondary).
    for (const [prop, key] of [['--store-name-color', 'color'], ['--store-name-color2', 'color2'], ['--store-name-color3', 'color3'], ['--store-name-secondary', 'secondary']]) {
      const value = safeColor(payload[key]);
      if (value) sample.style.setProperty(prop, value);
    }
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

  if (item.type === 'badge') {
    const sample = document.createElement('span');
    sample.className = 'store-badge-sample';
    if (payload.color && safeColor(payload.color)) {
      sample.style.borderColor = safeColor(payload.color);
      sample.style.color = safeColor(payload.color);
    }
    sample.append(badgeIconNode(item), document.createTextNode(rarityLabel(item)));
    wrap.append(sample);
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

/* v15.10: buy/refund confirmation dialog + coin history. */
let pendingConfirm = null;

function closeConfirm() {
  pendingConfirm = null;
  try { els.confirmDialog?.close(); } catch { /* already closed */ }
}

function openConfirm(mode, item) {
  if (!els.confirmDialog) return;
  pendingConfirm = { mode, item };
  const balance = wallet && typeof wallet.balance === 'number' ? wallet.balance : 0;
  const price = Number(item.priceCoins) || 0;
  if (els.confirmEarn) els.confirmEarn.hidden = true;
  if (els.confirmNote) els.confirmNote.hidden = true;
  if (mode === 'sell') {
    const sell = badgeSellCoins(item);
    if (els.confirmTitle) els.confirmTitle.textContent = t('store.confirmSellTitle', { name: itemName(item) });
    if (els.confirmBody) els.confirmBody.textContent = t('store.confirmSellBody', { coins: sell });
    if (els.confirmYes) els.confirmYes.textContent = t('store.confirmSell', { coins: sell });
    if (els.confirmYes) els.confirmYes.disabled = sell <= 0;
  } else if (mode === 'refund') {
    if (els.confirmTitle) els.confirmTitle.textContent = t('store.confirmRefundTitle', { name: itemName(item) });
    if (els.confirmBody) els.confirmBody.textContent = t('store.confirmRefundBody', { coins: price });
    if (els.confirmYes) els.confirmYes.textContent = t('store.confirmRefund', { coins: price });
  } else {
    if (els.confirmTitle) els.confirmTitle.textContent = t('store.confirmBuyTitle', { name: itemName(item) });
    if (els.confirmBody) {
      els.confirmBody.textContent = t('store.confirmBuyBody', { coins: price, balance, after: balance - price })
        + (isBadge(item) ? ` ${t('store.badgeSellNote', { coins: badgeSellCoins(item) })}` : '');
    }
    if (els.confirmYes) els.confirmYes.textContent = t('store.confirmBuy', { coins: price });
    if (balance < price) {
      if (els.confirmYes) els.confirmYes.disabled = true;
      if (els.confirmEarn) els.confirmEarn.hidden = false;
      if (els.confirmNote) {
        els.confirmNote.hidden = false;
        els.confirmNote.textContent = t('store.needCoins', { need: price - balance });
      }
    } else if (els.confirmYes) {
      els.confirmYes.disabled = false;
    }
  }
  if (typeof els.confirmDialog.showModal === 'function') {
    if (!els.confirmDialog.open) els.confirmDialog.showModal();
  } else {
    els.confirmDialog.setAttribute('open', '');
  }
  els.confirmYes?.focus?.();
}

async function executeConfirm() {
  const pending = pendingConfirm;
  if (!pending) return;
  const { mode, item } = pending;
  closeConfirm();
  busyItemId = item.id;
  renderGrid();
  try {
    if (mode === 'sell') {
      const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/badge/sell`, {
        method: 'POST',
        body: JSON.stringify({ itemId: item.id })
      });
      profile = data.profile || profile;
      if (data.wallet) { wallet = data.wallet; publishBalance(); }
      setStatus(t('store.badgeSold', { coins: Number(data.soldCoins ?? badgeSellCoins(item)) }));
    } else if (mode === 'refund') {
      const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/refund`, {
        method: 'POST',
        body: JSON.stringify({ itemId: item.id })
      });
      profile = data.profile || profile;
      if (data.wallet) { wallet = data.wallet; publishBalance(); }
      setStatus(t('store.refunded', { coins: Number(item.priceCoins) || 0 }));
    } else {
      const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/claim`, {
        method: 'POST',
        body: JSON.stringify({ itemId: item.id })
      });
      profile = data.profile || profile;
      if (data.wallet) { wallet = data.wallet; publishBalance(); }
      setStatus(t('store.buySuccess', { name: itemName(item), coins: Number(item.priceCoins) || 0 }));
      grantAchievement('first-claim');
    }
    await refreshWallet();
    afterProfileUpdate();
    loadHistory();
  } catch (error) {
    if (error?.message === 'insufficient-coins') {
      setStatus(t('store.insufficient'));
      openConfirm('buy', item);
    } else if (mode === 'sell') {
      setStatus(error?.message === 'badge-sold' ? t('store.badgeGone') : t('store.sellBadgeFailed'));
    } else if (mode === 'refund') {
      setStatus(t('store.refundFailed'));
    } else {
      setStatus(t('store.buyFailed'));
    }
    busyItemId = '';
    renderGrid();
  }
}

els.confirmYes?.addEventListener('click', executeConfirm);
els.confirmNo?.addEventListener('click', closeConfirm);
els.confirmDialog?.addEventListener('click', (event) => {
  if (event.target === els.confirmDialog) closeConfirm();
});
els.confirmEarn?.addEventListener('click', () => {
  closeConfirm();
  try { window.HushAds?.showNow?.(); } catch { /* ads optional */ }
  setStatus(t('store.needCoins', { need: 1 }));
});

function historyReasonLabel(reason) {
  const value = String(reason || '');
  if (value === 'ad') return t('store.reasonAd');
  if (value === 'purchase') return t('store.reasonPurchase');
  if (value === 'refund') return t('store.reasonRefund');
  if (value === 'badge-sell') return t('store.reasonBadgeSell');
  if (value === 'sale-commission') return t('store.reasonSaleCommission');
  if (value === 'commission-clawback') return t('store.reasonCommissionClawback');
  if (value.startsWith('achievement:')) return `${t('store.reasonAchievement')} · ${value.slice('achievement:'.length)}`;
  return value;
}

async function loadHistory() {
  if (!els.historyList) return;
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/coins/history?limit=50`);
    const events = Array.isArray(data.events) ? data.events : [];
    els.historyList.replaceChildren();
    if (els.historyEmpty) els.historyEmpty.hidden = events.length > 0;
    const locale = getLanguage() === 'ar' ? 'ar' : 'en';
    for (const event of events) {
      const row = document.createElement('li');
      row.className = 'store-history-row';
      const label = document.createElement('span');
      label.className = 'store-history-label';
      const ref = String(event.refId || '').trim();
      label.textContent = ref && ref !== historyReasonLabel(event.reason)
        ? `${historyReasonLabel(event.reason)} · ${ref}`
        : historyReasonLabel(event.reason);
      const delta = document.createElement('strong');
      delta.className = Number(event.delta) >= 0 ? 'store-history-delta is-pos' : 'store-history-delta is-neg';
      delta.textContent = `${Number(event.delta) > 0 ? '+' : ''}${Number(event.delta) || 0}`;
      const meta = document.createElement('span');
      meta.className = 'store-history-meta';
      let when = '';
      if (event.at) {
        try { when = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(event.at)); } catch { when = ''; }
      }
      meta.textContent = [when, event.balanceAfter != null ? String(event.balanceAfter) : ''].filter(Boolean).join(' · ');
      row.append(label, delta, meta);
      els.historyList.append(row);
    }
  } catch { /* history is informational; the wallet chip still updates */ }
}
els.historyReload?.addEventListener('click', loadHistory);

function renderGrid() {
  if (!els.grid) return;
  clearSkeleton(els.grid);
  els.grid.replaceChildren();
  const owned = new Set(Array.isArray(profile?.ownedItemIds) ? profile.ownedItemIds : []);
  const soldBadges = new Set(Array.isArray(profile?.soldBadgeIds) ? profile.soldBadgeIds : []);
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
    if (isBadge(item)) {
      const rarityChip = document.createElement('span');
      rarityChip.className = `store-rarity-chip store-rarity--${badgeRarityId(item)}`;
      rarityChip.textContent = rarityLabel(item);
      head.append(rarityChip);
    }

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
    const isSoldBadge = isBadge(item) && soldBadges.has(item.id);
    const isEquipped = equipped[item.type] === item.id;
    const isBusy = busyItemId === item.id;

    const state = document.createElement('span');
    state.className = 'store-owned';
    state.textContent = isSoldBadge
      ? t('store.badgeSoldState')
      : isEquipped
        ? t('store.applied')
        : isOwned
          ? t('store.owned')
          : isCoinItem(item)
            ? t('store.coinsBadge', { coins: Number(item.priceCoins) })
            : t('store.freeBadge');
    foot.append(state);

    if (!isOwned && !isSoldBadge) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-primary btn-sm';
      button.textContent = isCoinItem(item)
        ? t('store.buyCoins', { coins: Number(item.priceCoins) })
        : t('store.claimFree');
      button.disabled = isBusy;
      button.addEventListener('click', async () => {
        if (isCoinItem(item)) {
          await refreshWallet();
          openConfirm('buy', item);
          return;
        }
        busyItemId = item.id;
        renderGrid();
        try {
          profile = await postAction('claim', { itemId: item.id }) || profile;
          setStatus(t('store.claimed'));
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
            grantAchievement('first-equip').then(() => loadHistory()).catch(() => {});
          } catch {
            setStatus(t('store.actionFailed'));
            busyItemId = '';
            renderGrid();
          }
        });
        actions.append(equip);
      }
      if (isBadge(item)) {
        // v15.21: badges sell back to the store once at half price (the
        // server computes the payout from the price actually paid).
        const sell = document.createElement('button');
        sell.type = 'button';
        sell.className = 'btn btn-quiet btn-sm';
        sell.textContent = t('store.sellBadge', { coins: badgeSellCoins(item) });
        sell.disabled = isBusy || badgeSellCoins(item) <= 0;
        sell.addEventListener('click', () => openConfirm('sell', item));
        actions.append(sell);
      } else if (isCoinItem(item)) {
        const refund = document.createElement('button');
        refund.type = 'button';
        refund.className = 'btn btn-quiet btn-sm';
        refund.textContent = t('store.refundCoins', { coins: Number(item.priceCoins) });
        refund.disabled = isBusy;
        refund.addEventListener('click', () => openConfirm('refund', item));
        actions.append(refund);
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
  // v15.18: skeleton cards while the catalog + wallet load.
  showSkeletonCards(els.grid, 6);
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
    loadHistory();
    setStatus('');
  } catch {
    if (els.grid) {
      clearSkeleton(els.grid);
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
  loadHistory();
});

loadStore();
