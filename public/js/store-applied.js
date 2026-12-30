import { getDeviceId } from './servers.js';

// Applies the current device's equipped Hush Store items to <body>.
// The CSS in store.css only targets this user's own messages/tiles/people
// entries (.is-self), so cosmetics never leak onto somebody else's nodes.

const COLOR_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const GLOW_RE = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/i;
const GRADIENT_RE = /^(?:linear|radial)-gradient\([#a-z0-9\s.,%()-]+\)$/i;
const STORE_VARS = [
  '--store-frame-color',
  '--store-frame-accent',
  '--store-frame-glow',
  '--store-name-color',
  '--store-name-color2',
  '--store-name-color3',
  '--store-name-secondary',
  '--store-theme-accent',
  '--store-theme-wash',
  '--store-banner',
  '--store-badge-color',
  '--store-badge-accent'
];
// v15.22: keep these in sync with src/store-catalog.js vocabularies.
// v15.27 adds sway/twinkle, rays/stars, outset, condensed/spaced + shadows.
const STORE_ANIMATIONS = new Set(['pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle']);
const STORE_PATTERNS = new Set(['dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars']);
const STORE_BORDERS = new Set(['solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset']);
const STORE_FONTS = new Set(['bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced']);
const STORE_SHADOWS = new Set(['soft', 'hard', 'neon']);

function safeColor(value) {
  const color = String(value || '').trim();
  return COLOR_RE.test(color) ? color : '';
}

function safeGradient(value) {
  const gradient = String(value || '').trim();
  return GRADIENT_RE.test(gradient) && !/url\s*\(|expression|javascript:/i.test(gradient) ? gradient : '';
}

export function applyStoreCosmetics(profile) {
  const body = document.body;
  if (!body) return;
  for (const cls of [...body.classList]) {
    if (
      cls.startsWith('store-equipped-') || cls.startsWith('store-item-')
      || cls.startsWith('store-anim-') || cls.startsWith('store-pattern-')
      || cls.startsWith('store-border-') || cls.startsWith('store-font-')
      || cls.startsWith('store-shadow-')
    ) body.classList.remove(cls);
  }
  for (const name of STORE_VARS) body.style.removeProperty(name);

  const equippedItems = profile?.equippedItems && typeof profile.equippedItems === 'object'
    ? profile.equippedItems
    : {};
  for (const [type, item] of Object.entries(equippedItems)) {
    if (!item || typeof item !== 'object') continue;
    const itemId = String(item.id || '').trim();
    if (!/^[a-z][a-z0-9-]{2,63}$/.test(itemId) || !/^[a-z][a-z0-9-]{2,31}$/.test(type)) continue;
    body.classList.add(`store-equipped-${type}`, `store-item-${itemId}`);
    const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};

    if (type === 'avatar-frame') {
      const color = safeColor(payload.color);
      const accent = safeColor(payload.accent);
      const glow = GLOW_RE.test(String(payload.glow || '').trim()) ? String(payload.glow).trim() : '';
      if (color) body.style.setProperty('--store-frame-color', color);
      if (accent) body.style.setProperty('--store-frame-accent', accent);
      if (glow) body.style.setProperty('--store-frame-glow', glow);
    }
    if (type === 'name-color') {
      const color = safeColor(payload.color);
      if (color) body.style.setProperty('--store-name-color', color);
      // v15.22: triple-stop name gradient feeds the shine animation.
      const color2 = safeColor(payload.color2);
      if (color2) body.style.setProperty('--store-name-color2', color2);
      const color3 = safeColor(payload.color3);
      if (color3) body.style.setProperty('--store-name-color3', color3);
    }
    if (type === 'theme') {
      const accent = safeColor(payload.accent);
      const wash = safeColor(payload.wash);
      if (accent) body.style.setProperty('--store-theme-accent', accent);
      if (wash) body.style.setProperty('--store-theme-wash', wash);
    }
    if (type === 'banner') {
      const banner = safeGradient(payload.background);
      if (banner) body.style.setProperty('--store-banner', banner);
    }
    if (type === 'name-color') {
      const secondary = safeColor(payload.secondary);
      if (secondary) body.style.setProperty('--store-name-secondary', secondary);
    }
    // v15.21: equipped badge — store.css paints a colored star pill after
    // this user's own author/member/tile names (body.store-equipped-badge).
    if (type === 'badge') {
      const color = safeColor(payload.color);
      const accent = safeColor(payload.accent);
      if (color) body.style.setProperty('--store-badge-color', color);
      if (accent) body.style.setProperty('--store-badge-accent', accent);
    }

    // v15.9 designer motion: whitelisted animation / pattern / font tokens
    // become body classes that store.css animates for this user's nodes.
    const animation = String(payload.animation || '');
    if (STORE_ANIMATIONS.has(animation)) body.classList.add(`store-anim-${animation}`);
    const pattern = String(payload.pattern || '');
    if (STORE_PATTERNS.has(pattern)) body.classList.add(`store-pattern-${pattern}`);
    const border = String(payload.border || '');
    if (STORE_BORDERS.has(border)) body.classList.add(`store-border-${border}`);
    const font = String(payload.font || '');
    if (STORE_FONTS.has(font)) body.classList.add(`store-font-${font}`);
    // v15.27: text-shadow preset for name designs.
    const shadow = String(payload.shadow || '');
    if (STORE_SHADOWS.has(shadow)) body.classList.add(`store-shadow-${shadow}`);
  }
}

export async function loadAndApplyStoreCosmetics() {
  try {
    const deviceId = getDeviceId();
    const response = await fetch(`/api/store/${encodeURIComponent(deviceId)}`, { cache: 'no-store' });
    if (!response.ok) return null;
    const data = await response.json().catch(() => ({}));
    applyStoreCosmetics(data.profile || {});
    return data.profile || null;
  } catch {
    return null;
  }
}

loadAndApplyStoreCosmetics();
