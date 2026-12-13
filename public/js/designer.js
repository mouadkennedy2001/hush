import { initI18n, onLanguageChange, t, getLanguage } from './i18n.js';
import { initTheme } from './theme.js';
import { getDeviceId } from './servers.js';
import { emojiUrl } from './emoji.js';
import { applyStoreCosmetics } from './store-applied.js';

initI18n();
initTheme();

const DRAFT_KEY = 'hush:designer-draft-v1';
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
  presets: document.querySelector('#designer-presets')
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
    nameColor: '#8b5cf6', nameSecondary: '#39c2d7',
    themeAccent: '#7c5cff', themeWash: '#ede9fe',
    animation: 'shine', pattern: 'none', font: 'inherit',
    emojiIds: ['sparkles', 'fire', 'crown'],
    soundIds: ['coin', 'success'],
    priceMode: 'free', priceCoins: 3,
    id: '', nameEn: '', nameAr: '', descEn: '', descAr: ''
  };
}

let state = defaultState();
let wallet = null;
let draftTimer = null;

function isAr() { return getLanguage() === 'ar'; }
function pick(en, ar) { return isAr() ? ar : en; }
function setStatus(message) { if (els.status) els.status.textContent = message || ''; }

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
  const response = await fetch(url, {
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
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

function renderPreview() {
  // Banner always previews the chosen gradient (the designer's canvas),
  // with the chosen pattern + animation layered on top.
  const gradient = `linear-gradient(${state.gradAngle}deg, ${state.grad1} 0%, ${state.grad2} 52%, ${state.grad3} 100%)`;
  if (els.banner) {
    els.banner.style.background = gradient;
    els.banner.className = `store-preview-banner designer-banner ${patternClass('designer')} ${state.type === 'banner' ? animationClass('designer') : ''}`.trim();
  }
  if (els.avatar) {
    els.avatar.style.outline = `3px solid ${state.color}`;
    els.avatar.style.outlineOffset = '3px';
    els.avatar.style.boxShadow = state.glow ? `0 0 0 6px ${hexToRgba(state.color, 0.45)}` : '';
    els.avatar.className = `store-preview-avatar designer-avatar ${animationClass('designer')}`.trim();
    if (els.avatarInitials) els.avatarInitials.textContent = initials(previewName());
  }
  if (els.previewName) {
    els.previewName.textContent = previewName();
    els.previewName.style.color = state.type === 'name-color' ? state.nameColor : '';
    els.previewName.style.background = state.type === 'name-color' && state.animation === 'shine'
      ? `linear-gradient(90deg, ${state.nameColor}, ${state.nameSecondary}, ${state.nameColor})`
      : '';
    els.previewName.style.webkitBackgroundClip = state.type === 'name-color' && state.animation === 'shine' ? 'text' : '';
    els.previewName.style.webkitTextFillColor = state.type === 'name-color' && state.animation === 'shine' ? 'transparent' : '';
    els.previewName.className = `store-preview-name designer-name font-${state.font} ${state.type === 'name-color' ? animationClass('designer') : ''}`.trim();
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
        secondary: state.nameSecondary,
        ...(state.font !== 'inherit' ? { font: state.font } : {}),
        ...(state.animation && state.animation !== 'none' ? { animation: state.animation } : {})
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
  state.font = segValue('designer-font') || 'inherit';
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
  setSegValue('designer-font', state.font);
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

function applyPreset(preset) {
  state.color = preset.color;
  state.accent = preset.accent;
  [state.grad1, state.grad2, state.grad3] = preset.g;
  state.nameColor = preset.nameColor;
  state.nameSecondary = preset.accent;
  state.themeAccent = preset.themeAccent;
  state.themeWash = preset.themeWash;
  syncInputsFromState();
  refresh();
}

function randomize() {
  const preset = PRESETS[Math.floor(Math.random() * PRESETS.length)];
  applyPreset(preset);
  const animations = ['pulse', 'shine', 'spin', 'float', 'none'];
  const patterns = ['dots', 'stripes', 'grid', 'sparkle', 'none'];
  state.animation = animations[Math.floor(Math.random() * animations.length)];
  state.pattern = patterns[Math.floor(Math.random() * patterns.length)];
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
wireSegmented('designer-font', (value) => { state.font = value; });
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
loadWallet();
