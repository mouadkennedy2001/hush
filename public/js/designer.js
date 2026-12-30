import { initI18n, onLanguageChange, t, getLanguage } from './i18n.js';
import { initTheme } from './theme.js';
import { getDeviceId } from './servers.js';
import { getAccountToken } from './accounts.js';
import { ensureDeviceProofToken } from './device-keys.js';
import { emojiUrl } from './emoji.js';
import { applyStoreCosmetics } from './store-applied.js';

initI18n();
initTheme();
document.title = t('meta.designerTitle');

const DRAFT_KEY = 'hush:designer-draft-v1';
const DRAFTS_KEY = 'hush:designer-drafts-v1';
const EMOJI_CHOICES = [
  'smile', 'laugh', 'love', 'cool', 'wink', 'party', 'wave', 'ok',
  'thumbsup', 'pray', 'strong', 'victory_hand', 'sparkles', 'fire',
  'star', 'rocket', 'gift', 'crown', 'gem', 'rainbow', 'moon', 'sun',
  'heart', 'eyes', 'check', 'hush', 'music', 'flower'
];
const SOUND_CHOICES = [
  'chime', 'sparkle', 'bubble', 'dingdong', 'coin', 'success', 'pop',
  'levelup', 'victory', 'achievement', 'drum_clap', 'whoosh', 'echo',
  'notification_soft', 'welcome', 'unlock'
];
const PRESETS = [
  { name: 'Aurora', color: '#7c5cff', accent: '#39c2d7', g: ['#111827', '#312e81', '#7c5cff'], nameColor: '#8b5cf6', themeAccent: '#7c5cff', themeWash: '#ede9fe' },
  { name: 'Sunset', color: '#ff7a59', accent: '#ffc857', g: ['#f59e0b', '#ff7a59', '#7c2d12'], nameColor: '#f06543', themeAccent: '#ea580c', themeWash: '#ffedd5' },
  { name: 'Ocean', color: '#0284c7', accent: '#2dd4bf', g: ['#0f766e', '#0369a1', '#172554'], nameColor: '#0e7490', themeAccent: '#0284c7', themeWash: '#e0f2fe' },
  { name: 'Emerald', color: '#12b981', accent: '#a3e635', g: ['#065f46', '#10b981', '#022c22'], nameColor: '#059669', themeAccent: '#059669', themeWash: '#d1fae5' },
  { name: 'Candy', color: '#ec4899', accent: '#facc15', g: ['#831843', '#ec4899', '#f9a8d4'], nameColor: '#db2777', themeAccent: '#db2777', themeWash: '#fce7f3' },
  { name: 'Gold', color: '#b8860b', accent: '#fde68a', g: ['#713f12', '#b45309', '#f59e0b'], nameColor: '#b45309', themeAccent: '#b45309', themeWash: '#fef3c7' }
];

const els = {
  status: document.querySelector('#designer-status'),
  previewName: document.querySelector('#designer-preview-name'),
  banner: document.querySelector('#designer-banner'),
  avatar: document.querySelector('#designer-avatar'),
  avatarInitials: document.querySelector('#designer-avatar-initials'),
  previewCopy: document.querySelector('#designer-preview-copy'),
  previewExtra: document.querySelector('#designer-preview-extra'),
  previewEmojis: document.querySelector('#designer-preview-emojis'),
  publishBtn: document.querySelector('#designer-publish'),
  resetBtn: document.querySelector('#designer-reset'),
  randomBtn: document.querySelector('#designer-random'),
  earnBtn: document.querySelector('#designer-earn'),
  earnProgress: document.querySelector('#designer-earn-progress'),
  earnBar: document.querySelector('#designer-earn-bar'),
  emojiPicker: document.querySelector('#designer-emoji-picker'),
  soundPicker: document.querySelector('#designer-sound-picker'),
  emojiCount: document.querySelector('#designer-emoji-count'),
  soundCount: document.querySelector('#designer-sound-count'),
  priceCoinsWrap: document.querySelector('#designer-price-coins-wrap'),
  presets: document.querySelector('#designer-presets'),
  draftName: document.querySelector('#designer-draft-name'),
  draftSaveBtn: document.querySelector('#designer-draft-save'),
  draftsList: document.querySelector('#designer-drafts'),
  exportBtn: document.querySelector('#designer-export'),
  importBtn: document.querySelector('#designer-import-btn'),
  importFile: document.querySelector('#designer-import-file'),
  editIdInput: document.querySelector('#designer-edit-id'),
  editLoadBtn: document.querySelector('#designer-edit-load'),
  updatePublishedBtn: document.querySelector('#designer-update-published'),
  statsItems: document.querySelector('#designer-stats-items'),
  statsSales: document.querySelector('#designer-stats-sales'),
  statsGross: document.querySelector('#designer-stats-gross'),
  statsCommission: document.querySelector('#designer-stats-commission'),
  statsReload: document.querySelector('#designer-stats-reload')
};

const inputs = {
  color: document.querySelector('#designer-color'),
  accent: document.querySelector('#designer-accent'),
  glow: document.querySelector('#designer-glow'),
  grad1: document.querySelector('#designer-grad1'),
  grad2: document.querySelector('#designer-grad2'),
  grad3: document.querySelector('#designer-grad3'),
  gradAngle: document.querySelector('#designer-grad-angle'),
  nameColor: document.querySelector('#designer-name-color'),
  nameColor2: document.querySelector('#designer-name-color2'),
  nameColor3: document.querySelector('#designer-name-color3'),
  nameSecondary: document.querySelector('#designer-name-secondary'),
  themeAccent: document.querySelector('#designer-theme-accent'),
  themeWash: document.querySelector('#designer-theme-wash'),
  id: document.querySelector('#designer-id'),
  nameEn: document.querySelector('#designer-name-en'),
  nameAr: document.querySelector('#designer-name-ar'),
  descEn: document.querySelector('#designer-desc-en'),
  descAr: document.querySelector('#designer-desc-ar'),
  priceCoins: document.querySelector('#designer-price-coins')
};

function defaultState() {
  return {
    type: 'avatar-frame',
    color: '#7c5cff', accent: '#39c2d7', glow: true,
    grad1: '#111827', grad2: '#312e81', grad3: '#7c5cff', gradAngle: 135,
    nameColor: '#8b5cf6', nameColor2: '#f59e0b', nameColor3: '#ec4899', nameSecondary: '#39c2d7',
    themeAccent: '#7c5cff', themeWash: '#ede9fe',
    animation: 'shine', pattern: 'none', border: 'none', font: 'inherit', shadow: 'none',
    emojiIds: ['sparkles', 'fire', 'crown'],
    soundIds: ['coin', 'success'],
    priceMode: 'free', priceCoins: 3,
    id: '', nameEn: '', nameAr: '', descEn: '', descAr: ''
  };
}

let state = defaultState();
let wallet = null;
let draftTimer = null;
let editingItemId = '';

function isAr() { return getLanguage() === 'ar'; }
function pick(en, ar) { return isAr() ? ar : en; }
function setStatus(message) { if (els.status) els.status.textContent = message || ''; }

// v15.22: mirror of the server contrast guard — a name color this close to
// white would be dropped on publish and would vanish on light surfaces.
function isNearWhiteHex(hex) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!match) return false;
  const n = parseInt(match[1], 16);
  const channel = (v) => {
    const srgb = v / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
  return luminance >= 0.97;
}

function hexToRgba(hex, alpha) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!match) return '';
  const n = parseInt(match[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

async function requestJson(url, options = {}) {
  const { headers: optionHeaders, ...rest } = options;
  const headers = { 'Content-Type': 'application/json', ...(optionHeaders || {}) };
  // v15.26: designer writes are store writes — carry the device proof
  // when this device has a signing key enrolled.
  if (String(rest.method || 'GET').toUpperCase() === 'POST' && String(url).startsWith('/api/store/')) {
    try {
      const token = await ensureDeviceProofToken({ accountToken: getAccountToken() });
      if (token) headers['X-Hush-Device-Proof'] = token;
    } catch { /* header is best-effort for not-yet-enrolled devices */ }
  }
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    ...rest,
    headers
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || 'designer-request-failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

function publishBalance(balance) {
  document.querySelectorAll('[data-coin-balance]').forEach((node) => {
    node.textContent = String(balance ?? 0);
  });
}

async function loadWallet() {
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/coins/wallet`);
    wallet = data.wallet || null;
    if (wallet) publishBalance(wallet.balance);
  } catch { /* balance chip stays at last known value */ }
}

function segValue(containerId) {
  const container = document.getElementById(containerId);
  const active = container?.querySelector('[aria-pressed="true"]');
  return active ? String(active.dataset.value || '') : '';
}

function setSegValue(containerId, value) {
  const container = document.getElementById(containerId);
  if (!container) return;
  for (const button of container.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.value === value));
  }
}

function applyVisibility() {
  for (const field of document.querySelectorAll('[data-for]')) {
    const types = String(field.dataset.for || '').split(/\s+/).filter(Boolean);
    // Labels carrying data-for-label only show for their own type.
    if (field.hasAttribute('data-for-label')) {
      field.hidden = field.dataset.forLabel !== state.type;
      continue;
    }
    field.hidden = !types.includes(state.type);
  }
  for (const button of document.querySelectorAll('.designer-type-btn')) {
    button.setAttribute('aria-pressed', String(button.dataset.type === state.type));
  }
  els.priceCoinsWrap.hidden = state.priceMode !== 'coins';
}

function animationClass(prefix) {
  return state.animation && state.animation !== 'none' ? `${prefix}-anim-${state.animation}` : '';
}
function patternClass(prefix) {
  return state.pattern && state.pattern !== 'none' ? `${prefix}-pattern-${state.pattern}` : '';
}
function borderClass(prefix) {
  return state.border && state.border !== 'none' ? `${prefix}-border-${state.border}` : '';
}

function renderPreview() {
  // Banner always previews the chosen gradient (the designer's canvas),
  // with the chosen pattern + animation layered on top.
  const gradient = `linear-gradient(${state.gradAngle}deg, ${state.grad1} 0%, ${state.grad2} 52%, ${state.grad3} 100%)`;
  if (els.banner) {
    els.banner.style.background = gradient;
    els.banner.className = `store-preview-banner designer-banner ${patternClass('designer')} ${borderClass('designer')} ${state.type === 'banner' ? animationClass('designer') : ''}`.trim();
  }
  if (els.avatar) {
    els.avatar.style.outline = `3px solid ${state.color}`;
    els.avatar.style.outlineOffset = '3px';
    els.avatar.style.boxShadow = state.glow ? `0 0 0 6px ${hexToRgba(state.color, 0.45)}` : '';
    // v15.22: the glow animation blooms in the chosen frame color.
    els.avatar.style.setProperty('--designer-glow-color', state.color);
    els.avatar.style.outlineStyle = state.border && state.border !== 'none' ? state.border : '';
    els.avatar.className = `store-preview-avatar designer-avatar ${animationClass('designer')} ${borderClass('designer')}`.trim();
    if (els.avatarInitials) els.avatarInitials.textContent = initials(previewName());
  }
  if (els.previewName) {
    els.previewName.textContent = previewName();
    els.previewName.style.color = state.type === 'name-color' ? state.nameColor : '';
    els.previewName.style.background = state.type === 'name-color' && state.animation === 'shine'
      ? `linear-gradient(90deg, ${state.nameColor}, ${state.nameColor2}, ${state.nameColor3}, ${state.nameSecondary}, ${state.nameColor})`
      : '';
    els.previewName.style.webkitBackgroundClip = state.type === 'name-color' && state.animation === 'shine' ? 'text' : '';
    els.previewName.style.webkitTextFillColor = state.type === 'name-color' && state.animation === 'shine' ? 'transparent' : '';
    // v15.27: text-shadow preset previews inline (mirrors store.css classes).
    const shadowPresets = {
      soft: '0 1px 2px rgba(15, 23, 42, 0.35)',
      hard: '2px 2px 0 rgba(15, 23, 42, 0.4)',
      neon: `0 0 6px ${state.nameColor}, 0 0 14px ${state.nameColor2}`
    };
    els.previewName.style.textShadow = state.type === 'name-color' && shadowPresets[state.shadow]
      ? shadowPresets[state.shadow] : '';
    els.previewName.className = `store-preview-name designer-name font-${state.font} ${borderClass('designer')} ${state.type === 'name-color' ? animationClass('designer') : ''}`.trim();
    // v15.22 contrast warning (mirrors the server guard in cleanPayload).
    const nearWhite = state.type === 'name-color'
      && [state.nameColor, state.nameColor2, state.nameColor3, state.nameSecondary].some(isNearWhiteHex);
    if (nearWhite) {
      setStatus(pick(
        'Warning: near-white name colors are dropped on publish — they vanish on light surfaces.',
        'تحذير: ألوان الاسم شبه البيضاء تُحذف عند النشر — فهي تختفي على الأسطح الفاتحة.'
      ));
    } else if (els.status && /near-white|شبه البيضاء/.test(els.status.textContent || '')) {
      setStatus('');
    }
  }
  if (els.previewCopy) {
    els.previewCopy.style.background = state.type === 'theme' ? state.themeWash : '';
    els.previewCopy.style.borderRadius = state.type === 'theme' ? '10px' : '';
    els.previewCopy.style.padding = state.type === 'theme' ? '8px 10px' : '';
    els.previewCopy.style.border = state.type === 'theme' ? `1px solid ${state.themeAccent}` : '';
  }

  if (els.previewExtra) {
    els.previewExtra.replaceChildren();
    if (state.type === 'sound-pack') {
      for (const soundId of state.soundIds.slice(0, 6)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'store-sound-chip';
        chip.textContent = `Play: ${soundId}`;
        chip.addEventListener('click', () => playSound(soundId));
        els.previewExtra.append(chip);
      }
    }
    if (state.type === 'theme') {
      const sample = document.createElement('span');
      sample.className = 'store-badge';
      sample.textContent = `Accent ${state.themeAccent} · Wash ${state.themeWash}`;
      els.previewExtra.append(sample);
    }
  }

  if (els.previewEmojis) {
    els.previewEmojis.replaceChildren();
    if (state.type === 'emoji-pack') {
      for (const emojiId of state.emojiIds.slice(0, 10)) {
        const img = document.createElement('img');
        img.src = emojiUrl(emojiId);
        img.alt = emojiId;
        img.loading = 'lazy';
        els.previewEmojis.append(img);
      }
    }
  }
}

function previewName() {
  const value = String((isAr() ? state.nameAr : state.nameEn) || state.nameEn || state.nameAr || '').trim();
  return value || t('store.previewName') || 'Your design';
}

function initials(name) {
  const clean = String(name || '').trim();
  return clean ? clean.slice(0, 2).toUpperCase() : '?';
}

function playSound(soundId) {
  const audio = new Audio(`/sounds/${encodeURIComponent(soundId)}.wav`);
  audio.play().catch(() => {});
}

function buildPayload() {
  const shared = {};
  if (state.animation && state.animation !== 'none') shared.animation = state.animation;
  if (state.pattern && state.pattern !== 'none') shared.pattern = state.pattern;
  if (state.border && state.border !== 'none') shared.border = state.border;
  switch (state.type) {
    case 'avatar-frame':
      return {
        color: state.color,
        accent: state.accent,
        ...(state.glow ? { glow: hexToRgba(state.color, 0.45) } : {}),
        ...shared
      };
    case 'banner':
      return {
        background: `linear-gradient(${state.gradAngle}deg, ${state.grad1} 0%, ${state.grad2} 52%, ${state.grad3} 100%)`,
        ...shared
      };
    case 'name-color':
      return {
        color: state.nameColor,
        // v15.22: triple-stop gradient (color -> color2 -> color3 -> secondary).
        color2: state.nameColor2,
        color3: state.nameColor3,
        secondary: state.nameSecondary,
        ...(state.font !== 'inherit' ? { font: state.font } : {}),
        // v15.27: text-shadow preset (soft/hard/neon).
        ...(state.shadow && state.shadow !== 'none' ? { shadow: state.shadow } : {}),
        ...(state.animation && state.animation !== 'none' ? { animation: state.animation } : {}),
        ...(state.border && state.border !== 'none' ? { border: state.border } : {})
      };
    case 'theme':
      return { accent: state.themeAccent, wash: state.themeWash, ...shared };
    case 'emoji-pack':
      return { emojiIds: [...state.emojiIds] };
    case 'sound-pack':
      return { soundIds: [...state.soundIds] };
    default:
      return {};
  }
}

function syncStateFromInputs() {
  state.color = inputs.color?.value || state.color;
  state.accent = inputs.accent?.value || state.accent;
  state.glow = Boolean(inputs.glow?.checked);
  state.grad1 = inputs.grad1?.value || state.grad1;
  state.grad2 = inputs.grad2?.value || state.grad2;
  state.grad3 = inputs.grad3?.value || state.grad3;
  state.gradAngle = Number(inputs.gradAngle?.value ?? state.gradAngle) || 135;
  state.nameColor = inputs.nameColor?.value || state.nameColor;
  state.nameColor2 = inputs.nameColor2?.value || state.nameColor2;
  state.nameColor3 = inputs.nameColor3?.value || state.nameColor3;
  state.nameSecondary = inputs.nameSecondary?.value || state.nameSecondary;
  state.themeAccent = inputs.themeAccent?.value || state.themeAccent;
  state.themeWash = inputs.themeWash?.value || state.themeWash;
  state.id = inputs.id?.value || '';
  state.nameEn = inputs.nameEn?.value || '';
  state.nameAr = inputs.nameAr?.value || '';
  state.descEn = inputs.descEn?.value || '';
  state.descAr = inputs.descAr?.value || '';
  state.priceCoins = Math.min(999, Math.max(1, Math.trunc(Number(inputs.priceCoins?.value) || 1)));
  state.animation = segValue('designer-animation') || 'none';
  state.pattern = segValue('designer-pattern') || 'none';
  state.border = segValue('designer-border') || 'none';
  state.font = segValue('designer-font') || 'inherit';
  state.shadow = segValue('designer-shadow') || 'none';
  state.priceMode = segValue('designer-price-mode') || 'free';
}

function syncInputsFromState() {
  if (inputs.color) inputs.color.value = state.color;
  if (inputs.accent) inputs.accent.value = state.accent;
  if (inputs.glow) inputs.glow.checked = state.glow;
  if (inputs.grad1) inputs.grad1.value = state.grad1;
  if (inputs.grad2) inputs.grad2.value = state.grad2;
  if (inputs.grad3) inputs.grad3.value = state.grad3;
  if (inputs.gradAngle) inputs.gradAngle.value = String(state.gradAngle);
  if (inputs.nameColor) inputs.nameColor.value = state.nameColor;
  if (inputs.nameColor2) inputs.nameColor2.value = state.nameColor2;
  if (inputs.nameColor3) inputs.nameColor3.value = state.nameColor3;
  if (inputs.nameSecondary) inputs.nameSecondary.value = state.nameSecondary;
  if (inputs.themeAccent) inputs.themeAccent.value = state.themeAccent;
  if (inputs.themeWash) inputs.themeWash.value = state.themeWash;
  if (inputs.id) inputs.id.value = state.id;
  if (inputs.nameEn) inputs.nameEn.value = state.nameEn;
  if (inputs.nameAr) inputs.nameAr.value = state.nameAr;
  if (inputs.descEn) inputs.descEn.value = state.descEn;
  if (inputs.descAr) inputs.descAr.value = state.descAr;
  if (inputs.priceCoins) inputs.priceCoins.value = String(state.priceCoins);
  setSegValue('designer-animation', state.animation);
  setSegValue('designer-pattern', state.pattern);
  setSegValue('designer-border', state.border || 'none');
  setSegValue('designer-font', state.font);
  setSegValue('designer-shadow', state.shadow || 'none');
  setSegValue('designer-price-mode', state.priceMode);
  syncPickers();
}

function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(state)); } catch { /* ignore */ }
  }, 250);
}

function loadDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') state = { ...defaultState(), ...parsed };
  } catch { /* corrupt draft: start fresh */ }
}

function refresh() {
  syncStateFromInputs();
  applyVisibility();
  renderPreview();
  saveDraft();
}

/* v15.10: full-design templates (one click = type + every layer set). */
const TEMPLATES = {
  frame: () => ({
    type: 'avatar-frame', color: '#7c5cff', accent: '#39c2d7', glow: true,
    animation: 'bounce', pattern: 'waves', border: 'double', font: 'inherit'
  }),
  banner: () => ({
    type: 'banner', grad1: '#f59e0b', grad2: '#ff7a59', grad3: '#7c2d12', gradAngle: 135,
    animation: 'float', pattern: 'waves', border: 'dashed'
  }),
  name: () => ({
    type: 'name-color', nameColor: '#8b5cf6', nameColor2: '#f59e0b', nameColor3: '#ec4899', nameSecondary: '#39c2d7',
    animation: 'shine', pattern: 'none', border: 'dotted', font: 'handwritten', shadow: 'soft'
  }),
  theme: () => ({
    type: 'theme', themeAccent: '#0284c7', themeWash: '#e0f2fe',
    animation: 'pulse', pattern: 'dots', border: 'solid'
  }),
  emoji: () => ({
    type: 'emoji-pack', emojiIds: ['sparkles', 'fire', 'crown', 'gem', 'star', 'rocket']
  }),
  sound: () => ({
    type: 'sound-pack', soundIds: ['coin', 'success', 'chime', 'sparkle', 'levelup']
  })
};

function applyTemplate(key) {
  const make = TEMPLATES[String(key || '')];
  if (!make) return;
  state = { ...state, ...make() };
  editingItemId = '';
  if (els.updatePublishedBtn) els.updatePublishedBtn.disabled = true;
  syncInputsFromState();
  applyVisibility();
  renderPreview();
  saveDraft();
  setStatus(pick('Template applied — make it yours, then publish.', 'تم تطبيق القالب — عدّله على ذوقك ثم انشر.'));
}
for (const button of document.querySelectorAll('.designer-template-btn')) {
  button.addEventListener('click', () => applyTemplate(button.dataset.template));
}

/* v15.10: multiple named drafts (plus the legacy autosave). */
function readDrafts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((d) => d && typeof d === 'object' && d.state) : [];
  } catch { return []; }
}
function writeDrafts(drafts) {
  try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts.slice(0, 24))); } catch { /* ignore */ }
}
function renderDraftList() {
  if (!els.draftsList) return;
  const drafts = readDrafts();
  els.draftsList.replaceChildren();
  for (const draft of drafts) {
    const row = document.createElement('div');
    row.className = 'designer-draft-row-item';
    const name = document.createElement('span');
    name.className = 'designer-draft-item-name';
    name.textContent = String(draft.name || 'Draft');
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'btn btn-quiet btn-sm';
    load.textContent = t('designer.loadDraft');
    load.addEventListener('click', () => {
      state = { ...defaultState(), ...structuredClone(draft.state) };
      editingItemId = '';
      if (els.updatePublishedBtn) els.updatePublishedBtn.disabled = true;
      syncInputsFromState();
      applyVisibility();
      renderPreview();
      saveDraft();
      setStatus(`${t('designer.loadDraft')}: ${name.textContent}`);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-quiet btn-sm';
    del.textContent = t('designer.deleteDraft');
    del.addEventListener('click', () => {
      writeDrafts(readDrafts().filter((d) => d.name !== draft.name));
      renderDraftList();
    });
    row.append(name, load, del);
    els.draftsList.append(row);
  }
}
els.draftSaveBtn?.addEventListener('click', () => {
  syncStateFromInputs();
  const fallback = state.id || state.nameEn || `draft-${Date.now().toString(36).slice(-4)}`;
  const name = String(els.draftName?.value || '').trim().slice(0, 48) || fallback;
  const drafts = readDrafts().filter((d) => d.name !== name);
  drafts.unshift({ name, savedAt: Date.now(), state: structuredClone(state) });
  writeDrafts(drafts);
  renderDraftList();
  setStatus(`${t('designer.saveDraft')}: ${name}`);
});

/* v15.10: export / import a design as a JSON file. */
function stateToDesignBody() {
  const priceCoins = state.priceMode === 'coins' ? state.priceCoins : 0;
  return {
    id: slugify(state.id) || slugify(state.nameEn) || 'my-design',
    type: state.type,
    nameEn: state.nameEn || previewName(),
    nameAr: state.nameAr || state.nameEn,
    descriptionEn: state.descEn,
    descriptionAr: state.descAr,
    price: priceCoins > 0 ? 'coins' : 'free',
    priceCoins,
    payload: buildPayload()
  };
}
els.exportBtn?.addEventListener('click', () => {
  syncStateFromInputs();
  const design = stateToDesignBody();
  const file = {
    app: 'hush-designer', version: 1, exportedAt: new Date().toISOString(),
    design, state: structuredClone(state)
  };
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `hush-designer-${design.id}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(t('designer.exported'));
});
els.importBtn?.addEventListener('click', () => els.importFile?.click());

// v15.24 review: an imported design file is untrusted input — its fields
// flow straight into style sinks (backgrounds, outlines, class names) in
// renderPreview. Validate every field against the designer's own
// vocabularies before use: hex colors only (no url()/expression), known
// enum values, bounded numbers and id lists. Anything off-spec falls back
// to the default instead of reaching the DOM CSSOM.
const DESIGNER_TYPES = new Set(['avatar-frame', 'banner', 'name-color', 'theme', 'emoji-pack', 'sound-pack']);
const DESIGNER_ANIMATIONS = new Set(['none', 'pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle']);
const DESIGNER_PATTERNS = new Set(['none', 'dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars']);
const DESIGNER_BORDERS = new Set(['none', 'solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset']);
const DESIGNER_FONTS = new Set(['inherit', 'bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced']);
const DESIGNER_SHADOWS = new Set(['none', 'soft', 'hard', 'neon']);
function cleanHexColor(value, fallback) {
  return /^#[0-9a-f]{6}$/i.test(String(value ?? '')) ? String(value) : fallback;
}
function cleanEnumValue(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}
function cleanIdList(value, maxItems, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .filter((entry) => typeof entry === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/i.test(entry))
    .slice(0, maxItems);
}
function cleanDesignerText(value, maxLength) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, ' ').trim().slice(0, maxLength);
}
function sanitizeImportedState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;
  const angle = Number(raw.gradAngle);
  const priceCoins = Math.trunc(Number(raw.priceCoins));
  return {
    ...base,
    type: cleanEnumValue(raw.type, DESIGNER_TYPES, base.type),
    color: cleanHexColor(raw.color, base.color),
    accent: cleanHexColor(raw.accent, base.accent),
    glow: raw.glow === true,
    grad1: cleanHexColor(raw.grad1, base.grad1),
    grad2: cleanHexColor(raw.grad2, base.grad2),
    grad3: cleanHexColor(raw.grad3, base.grad3),
    gradAngle: Number.isFinite(angle) ? Math.min(360, Math.max(0, angle)) : base.gradAngle,
    nameColor: cleanHexColor(raw.nameColor, base.nameColor),
    nameColor2: cleanHexColor(raw.nameColor2, base.nameColor2),
    nameColor3: cleanHexColor(raw.nameColor3, base.nameColor3),
    nameSecondary: cleanHexColor(raw.nameSecondary, base.nameSecondary),
    themeAccent: cleanHexColor(raw.themeAccent, base.themeAccent),
    themeWash: cleanHexColor(raw.themeWash, base.themeWash),
    animation: cleanEnumValue(raw.animation, DESIGNER_ANIMATIONS, base.animation),
    pattern: cleanEnumValue(raw.pattern, DESIGNER_PATTERNS, base.pattern),
    border: cleanEnumValue(raw.border, DESIGNER_BORDERS, base.border),
    font: cleanEnumValue(raw.font, DESIGNER_FONTS, base.font),
    shadow: cleanEnumValue(raw.shadow, DESIGNER_SHADOWS, base.shadow),
    emojiIds: cleanIdList(raw.emojiIds, 24, base.emojiIds),
    soundIds: cleanIdList(raw.soundIds, 12, base.soundIds),
    priceMode: raw.priceMode === 'coins' ? 'coins' : 'free',
    priceCoins: Number.isFinite(priceCoins) ? Math.min(100000, Math.max(0, priceCoins)) : base.priceCoins,
    id: slugify(raw.id),
    nameEn: cleanDesignerText(raw.nameEn, 60),
    nameAr: cleanDesignerText(raw.nameAr, 60),
    descEn: cleanDesignerText(raw.descEn, 300),
    descAr: cleanDesignerText(raw.descAr, 300)
  };
}

els.importFile?.addEventListener('change', async () => {
  const file = els.importFile.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const sourceState = parsed?.state && typeof parsed.state === 'object'
      ? parsed.state
      : (parsed?.design?.state && typeof parsed.design.state === 'object' ? parsed.design.state : null);
    if (sourceState) {
      state = sanitizeImportedState(sourceState);
    } else {
      const design = parsed?.design && typeof parsed.design === 'object' ? parsed.design : parsed;
      if (!design || typeof design !== 'object' || !design.type) throw new Error('bad-import');
      state = stateFromPublishedItem(design);
    }
    if (!state || typeof state !== 'object' || !state.type) throw new Error('bad-import');
    editingItemId = '';
    if (els.updatePublishedBtn) els.updatePublishedBtn.disabled = true;
    syncInputsFromState();
    applyVisibility();
    renderPreview();
    saveDraft();
    setStatus(pick('Design imported.', 'تم استيراد التصميم.'));
  } catch {
    setStatus(t('designer.importFailed'));
  } finally {
    if (els.importFile) els.importFile.value = '';
  }
});

/* v15.10: designer sales statistics. */
async function loadStats() {
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/designer/stats`);
    const stats = data.stats || {};
    if (els.statsItems) els.statsItems.textContent = String(stats.itemCount ?? 0);
    if (els.statsSales) els.statsSales.textContent = String(stats.totalSales ?? 0);
    if (els.statsGross) els.statsGross.textContent = String(stats.grossCoins ?? 0);
    if (els.statsCommission) els.statsCommission.textContent = String(stats.commissionCoins ?? 0);
    if (stats.wallet) { wallet = stats.wallet; publishBalance(wallet.balance); }
  } catch { /* stats chip keeps its last values */ }
}
els.statsReload?.addEventListener('click', loadStats);

/* v15.10: edit a design you published (price, names, descriptions, layers). */
function stateFromPublishedItem(item) {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
  const next = defaultState();
  next.type = String(item.type || 'avatar-frame');
  next.id = String(item.id || '');
  next.nameEn = String(item.nameEn || '');
  next.nameAr = String(item.nameAr || '');
  next.descEn = String(item.descriptionEn || '');
  next.descAr = String(item.descriptionAr || '');
  next.priceMode = item.price === 'coins' && Number(item.priceCoins) > 0 ? 'coins' : 'free';
  next.priceCoins = Math.max(1, Math.trunc(Number(item.priceCoins) || 3));
  if (payload.color) next.color = payload.color;
  if (payload.accent) next.accent = payload.accent;
  next.glow = Boolean(payload.glow);
  const hexes = String(payload.background || '').match(/#[0-9a-f]{6}/gi) || [];
  if (hexes.length >= 3) [next.grad1, next.grad2, next.grad3] = hexes.slice(0, 3);
  const angle = /linear-gradient\((\d+)deg/.exec(String(payload.background || ''));
  if (angle) next.gradAngle = Number(angle[1]);
  if (payload.color && next.type === 'name-color') next.nameColor = payload.color;
  // v15.22: triple-stop gradient stops round-trip through published edits.
  if (/^#[0-9a-f]{6}$/i.test(String(payload.color2 || ''))) next.nameColor2 = payload.color2;
  if (/^#[0-9a-f]{6}$/i.test(String(payload.color3 || ''))) next.nameColor3 = payload.color3;
  if (payload.secondary) next.nameSecondary = payload.secondary;
  if (payload.accent && next.type === 'theme') next.themeAccent = payload.accent;
  if (payload.wash) next.themeWash = payload.wash;
  if (payload.animation) next.animation = payload.animation;
  if (payload.pattern) next.pattern = payload.pattern;
  if (payload.border) next.border = payload.border;
  if (payload.font) next.font = payload.font;
  // v15.27: text-shadow preset round-trips through published edits.
  if (payload.shadow) next.shadow = payload.shadow;
  if (Array.isArray(payload.emojiIds)) next.emojiIds = [...payload.emojiIds];
  if (Array.isArray(payload.soundIds)) next.soundIds = [...payload.soundIds];
  return next;
}
els.editLoadBtn?.addEventListener('click', async () => {
  const id = String(els.editIdInput?.value || '').trim();
  if (!id) { setStatus(t('designer.notFoundEdit')); return; }
  try {
    const data = await requestJson('/api/store/catalog');
    const item = (Array.isArray(data.items) ? data.items : []).find((entry) => entry.id === id);
    if (!item || item.designerDeviceId !== getDeviceId()) {
      setStatus(t('designer.notFoundEdit'));
      return;
    }
    state = stateFromPublishedItem(item);
    editingItemId = item.id;
    if (els.updatePublishedBtn) els.updatePublishedBtn.disabled = false;
    syncInputsFromState();
    applyVisibility();
    renderPreview();
    setStatus(pick('Loaded for editing — change anything, then save.', 'تم التحميل للتحرير — عدّل أي شيء ثم احفظ.'));
  } catch {
    setStatus(t('designer.notFoundEdit'));
  }
});
els.updatePublishedBtn?.addEventListener('click', async () => {
  if (!editingItemId) return;
  syncStateFromInputs();
  const body = { ...stateToDesignBody(), id: editingItemId, itemId: editingItemId };
  els.updatePublishedBtn.disabled = true;
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/designer/update`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    if (data.wallet) { wallet = data.wallet; publishBalance(wallet.balance); }
    if (data.profile) applyStoreCosmetics(data.profile);
    setStatus(t('designer.updated'));
    loadStats();
  } catch {
    setStatus(t('designer.editFailed'));
  } finally {
    els.updatePublishedBtn.disabled = false;
  }
});

function applyPreset(preset) {
  state.color = preset.color;
  state.accent = preset.accent;
  [state.grad1, state.grad2, state.grad3] = preset.g;
  state.nameColor = preset.nameColor;
  state.nameColor2 = preset.g[1];
  state.nameColor3 = preset.g[2];
  state.nameSecondary = preset.accent;
  state.themeAccent = preset.themeAccent;
  state.themeWash = preset.themeWash;
  syncInputsFromState();
  refresh();
}

function randomize() {
  const preset = PRESETS[Math.floor(Math.random() * PRESETS.length)];
  applyPreset(preset);
  const animations = ['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle', 'none'];
  const patterns = ['dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars', 'none'];
  const borders = ['none', 'solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset'];
  const shadows = ['none', 'soft', 'hard', 'neon'];
  state.animation = animations[Math.floor(Math.random() * animations.length)];
  state.pattern = patterns[Math.floor(Math.random() * patterns.length)];
  state.border = borders[Math.floor(Math.random() * borders.length)];
  state.shadow = shadows[Math.floor(Math.random() * shadows.length)];
  state.gradAngle = [45, 90, 135, 180, 225][Math.floor(Math.random() * 5)];
  syncInputsFromState();
  refresh();
}

function syncPickers() {
  if (els.emojiPicker) {
    for (const button of els.emojiPicker.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(state.emojiIds.includes(button.dataset.emoji)));
    }
  }
  if (els.soundPicker) {
    for (const button of els.soundPicker.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(state.soundIds.includes(button.dataset.sound)));
    }
  }
  if (els.emojiCount) els.emojiCount.textContent = `(${state.emojiIds.length})`;
  if (els.soundCount) els.soundCount.textContent = `(${state.soundIds.length})`;
}

function buildPickers() {
  if (els.emojiPicker) {
    els.emojiPicker.replaceChildren();
    for (const emojiId of EMOJI_CHOICES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'designer-pick-emoji';
      button.dataset.emoji = emojiId;
      button.setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-label', emojiId);
      button.title = emojiId;
      const img = document.createElement('img');
      img.src = emojiUrl(emojiId);
      img.alt = '';
      img.loading = 'lazy';
      button.append(img);
      button.addEventListener('click', () => {
        if (state.emojiIds.includes(emojiId)) state.emojiIds = state.emojiIds.filter((id) => id !== emojiId);
        else state.emojiIds = [...state.emojiIds, emojiId].slice(0, 24);
        syncPickers();
        refresh();
      });
      els.emojiPicker.append(button);
    }
  }
  if (els.soundPicker) {
    els.soundPicker.replaceChildren();
    for (const soundId of SOUND_CHOICES) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'designer-pick-sound';
      button.dataset.sound = soundId;
      button.setAttribute('aria-pressed', 'false');
      button.textContent = `Play: ${soundId}`;
      button.addEventListener('click', () => {
        if (state.soundIds.includes(soundId)) state.soundIds = state.soundIds.filter((id) => id !== soundId);
        else state.soundIds = [...state.soundIds, soundId].slice(0, 24);
        syncPickers();
        playSound(soundId);
        refresh();
      });
      els.soundPicker.append(button);
    }
  }
  if (els.presets) {
    els.presets.replaceChildren();
    for (const preset of PRESETS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'designer-preset';
      button.title = preset.name;
      button.setAttribute('aria-label', preset.name);
      button.style.background = `linear-gradient(135deg, ${preset.g[0]}, ${preset.g[1]}, ${preset.g[2]})`;
      button.addEventListener('click', () => applyPreset(preset));
      els.presets.append(button);
    }
  }
}

async function publish() {
  syncStateFromInputs();
  let id = slugify(state.id) || slugify(state.nameEn);
  if (!inputs.id?.value && id) {
    state.id = id;
    if (inputs.id) inputs.id.value = id;
  }
  if (!id) id = `design-${Date.now().toString(36).slice(-6)}`;
  const priceCoins = state.priceMode === 'coins' ? state.priceCoins : 0;
  const body = {
    id,
    type: state.type,
    nameEn: state.nameEn || previewName(),
    nameAr: state.nameAr || state.nameEn,
    descriptionEn: state.descEn,
    descriptionAr: state.descAr,
    price: priceCoins > 0 ? 'coins' : 'free',
    priceCoins,
    payload: buildPayload()
  };
  els.publishBtn.disabled = true;
  setStatus(pick('Publishing…', 'جارٍ النشر…'));
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/publish`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
    wallet = data.wallet || wallet;
    if (wallet) publishBalance(wallet.balance);
    if (data.profile) applyStoreCosmetics(data.profile);
    setStatus(`${t('designer.published')} ${pick('Open it in the Store:', 'افتحه في المتجر:')} /store`);
    loadStats();
    if (els.publishBtn) els.publishBtn.textContent = pick('Published', 'تم النشر');
    setTimeout(() => { if (els.publishBtn) els.publishBtn.textContent = pick('Publish to the Store', 'انشر في المتجر'); }, 2600);
  } catch (error) {
    const messages = {
      'item-exists': pick('That item id is taken by another designer — change the id.', 'هذا المعرف مستخدم من مصمم آخر — غيّر المعرف.'),
      'invalid-payload': pick('Add at least one emoji/sound to the pack.', 'أضف عنصرًا واحدًا على الأقل للحزمة.'),
      'invalid-item': pick('Give the design a name and a valid id.', 'أعطِ التصميم اسمًا ومعرفًا صالحًا.')
    };
    setStatus(messages[error.message] || t('designer.publishFailed'));
  } finally {
    els.publishBtn.disabled = false;
  }
}

function wireSegmented(containerId, onChange) {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-value]');
    if (!button) return;
    for (const entry of container.querySelectorAll('button')) {
      entry.setAttribute('aria-pressed', String(entry === button));
    }
    onChange(String(button.dataset.value || ''));
    refresh();
  });
}

for (const button of document.querySelectorAll('.designer-type-btn')) {
  button.addEventListener('click', () => {
    state.type = button.dataset.type || 'avatar-frame';
    if (!state.id) {
      const suggestion = slugify(state.nameEn) || `${state.type}-${Date.now().toString(36).slice(-4)}`;
      state.id = suggestion;
      if (inputs.id) inputs.id.value = suggestion;
    }
    applyVisibility();
    renderPreview();
    saveDraft();
  });
}

wireSegmented('designer-animation', (value) => { state.animation = value; });
wireSegmented('designer-pattern', (value) => { state.pattern = value; });
wireSegmented('designer-border', (value) => { state.border = value; });
wireSegmented('designer-font', (value) => { state.font = value; });
wireSegmented('designer-shadow', (value) => { state.shadow = value; });
wireSegmented('designer-price-mode', (value) => { state.priceMode = value; });

for (const input of Object.values(inputs)) {
  if (!input) continue;
  input.addEventListener('input', refresh);
  input.addEventListener('change', refresh);
}

els.randomBtn?.addEventListener('click', randomize);
els.publishBtn?.addEventListener('click', publish);
els.resetBtn?.addEventListener('click', () => {
  state = defaultState();
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
  syncInputsFromState();
  refresh();
  setStatus(pick('Draft reset.', 'تمت إعادة تعيين المسودة.'));
});
els.earnBtn?.addEventListener('click', async () => {
  if (els.earnBtn.disabled) return;
  els.earnBtn.disabled = true;
  els.earnProgress.hidden = false;
  requestAnimationFrame(() => { if (els.earnBar) els.earnBar.style.width = '100%'; });
  setStatus(pick('Watching the ad…', 'جارٍ مشاهدة الإعلان…'));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  try {
    const data = await requestJson(`/api/store/${encodeURIComponent(getDeviceId())}/coins/ad`, {
      method: 'POST',
      body: JSON.stringify({})
    });
    wallet = data.wallet || wallet;
    if (wallet) publishBalance(wallet.balance);
    setStatus(t('store.coinEarned'));
  } catch (error) {
    setStatus(error.status === 429
      ? pick('Today’s ad coins are done — come back tomorrow.', 'انتهت عملات اليوم — عد غدًا.')
      : pick('Could not earn the coin. Please try again.', 'تعذّر كسب العملة. حاول مرة أخرى.'));
  } finally {
    els.earnBtn.disabled = false;
    els.earnProgress.hidden = true;
    if (els.earnBar) els.earnBar.style.width = '0';
  }
});

document.querySelector('[data-designer-store-link]')?.addEventListener('click', () => {});

onLanguageChange(() => {
  document.title = t('meta.designerTitle');
  renderPreview();
  renderDraftList();
});

window.addEventListener('hush:coins-changed', (event) => {
  const balance = event.detail?.balance;
  if (typeof balance === 'number') publishBalance(balance);
});

loadDraft();
buildPickers();
syncInputsFromState();
applyVisibility();
renderPreview();
renderDraftList();
loadWallet();
loadStats();
