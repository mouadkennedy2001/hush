import { initI18n, onLanguageChange, t, getLanguage } from './i18n.js';
import { initTheme } from './theme.js';
import { renderProfileAvatar } from './profile-store.js';
import { appendOwnerBadges } from './owner-badges.js';
import { emojiUrl } from './emoji.js';

initI18n();
initTheme();
document.title = t('meta.profileFallbackTitle');

const COLOR_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const GLOW_RE = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/i;
const GRADIENT_RE = /^(?:linear|radial)-gradient\([#a-z0-9\s.,%()-]+\)$/i;
const DEVICE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

const TYPE_LABELS = {
  'avatar-frame': ['Avatar frames', 'إطارات الأفاتار'],
  banner: ['Banners', 'البنرات'],
  'name-color': ['Name colors', 'ألوان الاسم'],
  theme: ['Themes', 'الثيمات'],
  'emoji-pack': ['Emoji packs', 'حزم الإيموجي'],
  'sound-pack': ['Sound packs', 'حزم الأصوات'],
  badge: ['Badges', 'الشارات']
};

// v15.21 badge rarity tiers (mirrors src/store-catalog.js).
const BADGE_RARITY_PERCENT = { common: 60, rare: 25, epic: 10, legendary: 5 };

function badgeRarityId(item) {
  const rarity = String(item?.payload?.rarity || '');
  return rarity in BADGE_RARITY_PERCENT ? rarity : 'common';
}

function rarityLabel(item) {
  const rarity = badgeRarityId(item);
  return t(`store.rarity${rarity[0].toUpperCase()}${rarity.slice(1)}`);
}

const els = {
  loading: document.querySelector('#profile-loading'),
  card: document.querySelector('#profile-card'),
  error: document.querySelector('#profile-error'),
  errorTitle: document.querySelector('#profile-error-title'),
  banner: document.querySelector('#profile-banner'),
  avatar: document.querySelector('#profile-avatar'),
  name: document.querySelector('#profile-name'),
  badges: document.querySelector('#profile-badges'),
  copy: document.querySelector('#profile-copy'),
  items: document.querySelector('#profile-items'),
  empty: document.querySelector('#profile-empty'),
  collectionTitle: document.querySelector('#profile-collection-title'),
  copyLink: document.querySelector('#profile-copy-link'),
  openStore: document.querySelector('#profile-open-store'),
  status: document.querySelector('#profile-status')
};

let profile = null;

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

function initials(name) {
  const clean = String(name || '').trim();
  return clean ? clean.slice(0, 2).toUpperCase() : '?';
}

function displayName() {
  return String(profile?.displayName || '').trim() || t('store.defaultName');
}

function deviceIdFromPath() {
  const match = window.location.pathname.match(/^\/u\/([^/]+)\/?$/);
  if (!match) return '';
  try {
    const decoded = decodeURIComponent(match[1]);
    return DEVICE_ID_RE.test(decoded) ? decoded : '';
  } catch {
    return '';
  }
}

function showError(message) {
  if (els.loading) els.loading.hidden = true;
  if (els.card) els.card.hidden = true;
  if (els.error) els.error.hidden = false;
  if (els.errorTitle) els.errorTitle.textContent = message;
  document.title = t('profile.notFound');
}

function renderProfile() {
  if (!profile) return;
  const name = displayName();
  const equipped = profile.equippedItems && typeof profile.equippedItems === 'object' ? profile.equippedItems : {};
  const equippedIds = profile.equipped && typeof profile.equipped === 'object' ? profile.equipped : {};

  if (els.loading) els.loading.hidden = true;
  if (els.error) els.error.hidden = true;
  if (els.card) els.card.hidden = false;

  if (els.banner) {
    els.banner.style.background = '';
    const background = equipped.banner?.payload?.background;
    if (background && safeGradient(background)) els.banner.style.background = safeGradient(background);
  }

  if (els.avatar) {
    els.avatar.style.outline = '';
    els.avatar.style.boxShadow = '';
    els.avatar.style.removeProperty('--store-frame-color');
    const frame = equipped['avatar-frame']?.payload || {};
    if (frame.color && safeColor(frame.color)) {
      els.avatar.style.outline = `2px solid ${safeColor(frame.color)}`;
      els.avatar.style.outlineOffset = '2px';
      // v15.22: glow animation blooms in the frame color.
      els.avatar.style.setProperty('--store-frame-color', safeColor(frame.color));
    }
    if (frame.glow && GLOW_RE.test(String(frame.glow).trim())) {
      els.avatar.style.boxShadow = `0 0 0 5px ${String(frame.glow).trim()}`;
    }
    // v15.22: glow/wiggle/bounce join the profile frame animations.
    // v15.27: sway/twinkle join them too.
    const frameAnim = ['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle'].includes(String(frame.animation || ''))
      ? ` store-anim-${frame.animation}` : '';
    els.avatar.className = `public-profile-avatar${frameAnim}`;
    renderProfileAvatar(els.avatar, profile.pictureUrl || '', initials(name));
  }

  if (els.name) {
    els.name.textContent = name;
    els.name.style.color = '';
    const nameColor = equipped['name-color']?.payload?.color;
    if (nameColor && safeColor(nameColor)) els.name.style.color = safeColor(nameColor);
    const namePayload = equipped['name-color']?.payload || {};
    const nameAnim = ['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle'].includes(String(namePayload.animation || ''))
      ? ` store-anim-${namePayload.animation}` : '';
    const nameFont = ['bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced'].includes(String(namePayload.font || ''))
      ? ` font-${namePayload.font}` : '';
    // v15.27: text-shadow preset on the public profile name.
    const nameShadow = ['soft', 'hard', 'neon'].includes(String(namePayload.shadow || ''))
      ? ` store-shadow-${namePayload.shadow}` : '';
    // v15.22: gradient stops so the shine sweep paints on the public profile.
    for (const prop of ['--store-name-color', '--store-name-color2', '--store-name-color3', '--store-name-secondary']) {
      els.name.style.removeProperty(prop);
    }
    for (const [prop, key] of [['--store-name-color', 'color'], ['--store-name-color2', 'color2'], ['--store-name-color3', 'color3'], ['--store-name-secondary', 'secondary']]) {
      const value = safeColor(namePayload[key]);
      if (value) els.name.style.setProperty(prop, value);
    }
    els.name.className = `public-profile-name${nameAnim}${nameFont}${nameShadow}`;
  }

  if (els.badges) {
    els.badges.replaceChildren();
    appendOwnerBadges(els.badges, profile);
    // v15.21: the equipped store badge sits next to the owner badges.
    const equippedBadge = equipped.badge;
    if (equippedBadge && typeof equippedBadge === 'object') {
      const chip = document.createElement('span');
      chip.className = 'store-equipped-badge-chip';
      chip.title = rarityLabel(equippedBadge);
      const badgeColor = safeColor(equippedBadge.payload?.color);
      if (badgeColor) chip.style.setProperty('--store-badge-color', badgeColor);
      const icon = String(equippedBadge.payload?.icon || '');
      if (/^[a-z0-9_]+$/i.test(icon)) {
        const img = document.createElement('img');
        img.src = emojiUrl(icon);
        img.alt = '';
        img.loading = 'lazy';
        chip.append(img);
      } else {
        chip.append(document.createTextNode('\u2605'));
      }
      chip.append(document.createTextNode(rarityLabel(equippedBadge)));
      els.badges.append(chip);
    }
  }

  if (els.copy) els.copy.textContent = t('store.profileIntro');
  if (els.collectionTitle) els.collectionTitle.textContent = t('profile.collection');
  if (els.copyLink) els.copyLink.textContent = t('profile.copyLink');
  if (els.openStore) els.openStore.textContent = t('profile.openStore');

  document.title = t('meta.profileTitle', { name });

  if (els.items) {
    els.items.replaceChildren();
    const owned = Array.isArray(profile.ownedItems) ? profile.ownedItems : [];
    if (els.empty) els.empty.hidden = owned.length > 0;
    if (els.empty) els.empty.textContent = t('profile.noItems');
    for (const item of owned) {
      const card = document.createElement('div');
      card.className = 'public-profile-item';
      const title = document.createElement('strong');
      title.textContent = itemName(item);
      const meta = document.createElement('span');
      const isEquipped = equippedIds[item.type] === item.id;
      const rarityBit = item.type === 'badge' ? ` · ${rarityLabel(item)}` : '';
      meta.textContent = isEquipped
        ? `${typeLabel(item.type)}${rarityBit} · ${t('profile.equipped')}`
        : `${typeLabel(item.type)}${rarityBit}`;
      const desc = document.createElement('p');
      desc.textContent = itemDescription(item);
      card.append(title, meta, desc);
      els.items.append(card);
    }
  }
}

async function loadProfile() {
  const deviceId = deviceIdFromPath();
  if (!deviceId) {
    showError(t('profile.notFound'));
    return;
  }
  try {
    const response = await fetch(`/api/store/${encodeURIComponent(deviceId)}`, { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.profile) {
      showError(response.status === 404 || response.status === 400 ? t('profile.notFound') : t('profile.loadFailed'));
      return;
    }
    profile = data.profile;
    renderProfile();
  } catch {
    showError(t('profile.loadFailed'));
  }
}

els.copyLink?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    if (els.status) els.status.textContent = t('profile.linkCopied');
  } catch {
    window.prompt(t('profile.copyLink'), window.location.href);
  }
});

onLanguageChange(() => {
  if (profile) renderProfile();
  else if (els.error && !els.error.hidden && els.errorTitle) els.errorTitle.textContent = t('profile.notFound');
});

loadProfile();
