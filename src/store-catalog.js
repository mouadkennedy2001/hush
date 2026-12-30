import { CUSTOM_EMOJI_SET, SOUNDBOARD_SET } from './constants.js';

// Hush Store catalog (v15.8).
//
// This is the seed catalog. At startup it is copied into the Supabase
// `hush_store_items` table when that table is empty, so the store can keep
// living in Supabase even if this file changes later. Everything here is
// free forever: claiming an item only records ownership for a deviceId.
//
// Payloads are deliberately small and data-only. Clients turn them into CSS
// variables / previews; they never contain URLs, scripts, or HTML.

export const STORE_CATALOG_VERSION = '1.0.0';

export const STORE_TYPES = Object.freeze([
  Object.freeze({ id: 'avatar-frame', nameEn: 'Avatar frames', nameAr: 'إطارات الأفاتار' }),
  Object.freeze({ id: 'banner', nameEn: 'Banners', nameAr: 'البنرات' }),
  Object.freeze({ id: 'name-color', nameEn: 'Name colors', nameAr: 'ألوان الاسم' }),
  Object.freeze({ id: 'theme', nameEn: 'Themes', nameAr: 'الثيمات' }),
  Object.freeze({ id: 'emoji-pack', nameEn: 'Emoji packs', nameAr: 'حزم الإيموجي' }),
  Object.freeze({ id: 'sound-pack', nameEn: 'Sound packs', nameAr: 'حزم الأصوات' }),
  // v15.21: rarity badges — official-only collectibles (designers cannot
  // publish them), bought once with Hush Coins and sellable back to the
  // store exactly once at half the price paid.
  Object.freeze({ id: 'badge', nameEn: 'Badges', nameAr: 'الشارات' })
]);

/* ---------------- Badges (v15.21) ---------------- */

// Rarity tiers. The seed catalog mirrors these shares exactly
// (12 common / 4 rare / 2 epic / 1 legendary out of 19 badges — the rainbow
// badge was retired in v15.27, see RETIRED_STORE_ITEM_IDS below), and the
// sell-back price is a fixed percentage of what the buyer actually paid.
export const BADGE_RARITIES = Object.freeze({
  common: Object.freeze({ id: 'common', percent: 60, priceCoins: 4 }),
  rare: Object.freeze({ id: 'rare', percent: 25, priceCoins: 10 }),
  epic: Object.freeze({ id: 'epic', percent: 10, priceCoins: 25 }),
  legendary: Object.freeze({ id: 'legendary', percent: 5, priceCoins: 60 })
});
export const BADGE_RARITY_IDS = Object.freeze(Object.keys(BADGE_RARITIES));
const BADGE_RARITY_SET = new Set(BADGE_RARITY_IDS);

export const BADGE_SELL_PERCENT = 50;

/** Coins returned when a badge is sold back: 50% of the price paid, always less than paid. */
export function badgeSellPrice(paidCoins) {
  const paid = Math.max(0, Math.trunc(Number(paidCoins) || 0));
  if (paid <= 1) return 0;
  return Math.max(1, Math.floor(paid * BADGE_SELL_PERCENT / 100));
}

export function cleanBadgeRarity(value, fallback = 'common') {
  const rarity = String(value || '');
  return BADGE_RARITY_SET.has(rarity) ? rarity : fallback;
}

export function badgeRarityOf(item) {
  return cleanBadgeRarity(item?.payload?.rarity, 'common');
}

// Badge icons reuse the site's own emoji set (public/emoji/*.svg), so a
// badge chip never needs an external asset or an arbitrary URL.
export const BADGE_ICON_IDS = Object.freeze([
  'star', 'heart', 'moon', 'flower', 'coffee', 'ball', 'music', 'gift',
  'dice', 'pizza', 'game', 'rocket', 'gem', 'trophy', 'fox', 'ghost',
  'crown', 'fire', 'glowstar'
]);
const BADGE_ICON_SET = new Set(BADGE_ICON_IDS);

// v15.27: retired store items. The rainbow badge is removed from sale and
// display everywhere — the seed catalog no longer carries it, and
// normalizeStoreCatalogItem drops its id from locally saved catalogs and
// Supabase rows alike (the SQL migration also deactivates the row). A
// device that already owns one may still sell it back exactly once at 50%
// of the price actually paid (see sellBadge), then it is gone for good.
export const RETIRED_STORE_ITEM_IDS = Object.freeze(['badge-rainbow']);
const RETIRED_STORE_ITEM_SET = new Set(RETIRED_STORE_ITEM_IDS);
const RETIRED_BADGE_ITEMS = Object.freeze({
  'badge-rainbow': Object.freeze({
    id: 'badge-rainbow',
    type: 'badge',
    payload: Object.freeze({ rarity: 'rare' })
  })
});
export function isRetiredStoreItem(id) {
  return RETIRED_STORE_ITEM_SET.has(String(id || ''));
}
export function getRetiredBadgeItem(id) {
  return RETIRED_BADGE_ITEMS[String(id || '')] || null;
}

const STORE_TYPE_IDS = new Set(STORE_TYPES.map((type) => type.id));
const STORE_ITEM_ID_RE = /^[a-z][a-z0-9-]{2,63}$/;

function item(id, type, nameEn, nameAr, descriptionEn, descriptionAr, sortOrder, payload) {
  return Object.freeze({
    id,
    type,
    nameEn,
    nameAr,
    descriptionEn,
    descriptionAr,
    price: 'free',
    priceCoins: 0,
    designerDeviceId: '',
    salesCount: 0,
    sortOrder,
    payload: Object.freeze(payload)
  });
}

function badgeItem(id, rarity, nameEn, nameAr, descriptionEn, descriptionAr, sortOrder, payload) {
  const tier = BADGE_RARITIES[cleanBadgeRarity(rarity)];
  return Object.freeze({
    id,
    type: 'badge',
    nameEn,
    nameAr,
    descriptionEn,
    descriptionAr,
    price: 'coins',
    priceCoins: tier.priceCoins,
    designerDeviceId: '',
    salesCount: 0,
    sortOrder,
    payload: Object.freeze({ rarity: tier.id, ...payload })
  });
}

export const STORE_CATALOG = Object.freeze([
  item(
    'aurora-ring',
    'avatar-frame',
    'Aurora ring',
    'إطار الشفق',
    'A violet-blue ring with a soft glow for your avatar.',
    'إطار بنفسجي-أزرق بتوهج خفيف حول الأفاتار.',
    10,
    { color: '#7c5cff', accent: '#39c2d7', glow: 'rgba(124, 92, 255, 0.45)' }
  ),
  item(
    'sunset-ring',
    'avatar-frame',
    'Sunset ring',
    'إطار الغروب',
    'Warm coral and gold around your profile picture.',
    'مرجاني وذهبي دافئ حول صورة البروفايل.',
    20,
    { color: '#ff7a59', accent: '#ffc857', glow: 'rgba(255, 122, 89, 0.42)' }
  ),
  item(
    'emerald-ring',
    'avatar-frame',
    'Emerald ring',
    'إطار زمردي',
    'A fresh green ring that stays calm in every room.',
    'إطار أخضر منعش يبقى هادئًا في أي غرفة.',
    30,
    { color: '#12b981', accent: '#7ee2b8', glow: 'rgba(18, 185, 129, 0.4)' }
  ),

  item(
    'midnight-sky',
    'banner',
    'Midnight sky',
    'سماء منتصف الليل',
    'Deep navy fading into violet for your public profile.',
    'كحلي عميق يذوب في البنفسجي لبروفايلك العام.',
    40,
    { background: 'linear-gradient(135deg, #111827 0%, #312e81 52%, #7c5cff 100%)' }
  ),
  item(
    'desert-dawn',
    'banner',
    'Desert dawn',
    'فجر الصحراء',
    'Sand, coral, and warm light for a calm profile banner.',
    'رمل ومرجاني وضوء دافئ لبنر بروفايل هادئ.',
    50,
    { background: 'linear-gradient(135deg, #f59e0b 0%, #ff7a59 55%, #7c2d12 100%)' }
  ),
  item(
    'ocean-depth',
    'banner',
    'Ocean depth',
    'عمق المحيط',
    'Teal and deep blue waves for your profile header.',
    'فيروزي وأزرق عميق لرأس بروفايلك.',
    60,
    { background: 'linear-gradient(135deg, #0f766e 0%, #0369a1 58%, #172554 100%)' }
  ),

  item(
    'violet-name',
    'name-color',
    'Violet name',
    'اسم بنفسجي',
    'Paints your display name violet in rooms and servers.',
    'يصبغ اسمك المعروض بالبنفسجي في الغرف والسيرفرات.',
    70,
    { color: '#8b5cf6' }
  ),
  item(
    'coral-name',
    'name-color',
    'Coral name',
    'اسم مرجاني',
    'A warm coral name color that is easy to spot.',
    'لون اسم مرجاني دافئ وسهل الملاحظة.',
    80,
    { color: '#f06543' }
  ),
  item(
    'gold-name',
    'name-color',
    'Gold name',
    'اسم ذهبي',
    'A golden display name for your own messages.',
    'اسم ذهبي لرسائلك الخاصة.',
    90,
    { color: '#b8860b' }
  ),

  item(
    'violet-theme',
    'theme',
    'Violet hush theme',
    'ثيم البنفسجي',
    'Violet accents on your own messages and tiles.',
    'لمسات بنفسجية على رسائلك وبلاطاتك.',
    100,
    { accent: '#7c5cff', wash: '#ede9fe' }
  ),
  item(
    'ocean-theme',
    'theme',
    'Ocean hush theme',
    'ثيم المحيط',
    'Calm blue accents on your own messages and tiles.',
    'لمسات زرقاء هادئة على رسائلك وبلاطاتك.',
    110,
    { accent: '#0284c7', wash: '#e0f2fe' }
  ),
  item(
    'sunset-theme',
    'theme',
    'Sunset hush theme',
    'ثيم الغروب',
    'Warm sunset accents on your own messages and tiles.',
    'لمسات دافئة بلون الغروب على رسائلك وبلاطاتك.',
    120,
    { accent: '#ea580c', wash: '#ffedd5' }
  ),

  item(
    'faces-pack',
    'emoji-pack',
    'Faces pack',
    'حزمة الوجوه',
    'Smiles, laughs, and feelings for quick reactions.',
    'ابتسامات وضحك ومشاعر لتفاعلات سريعة.',
    130,
    { emojiIds: Object.freeze(['smile', 'laugh', 'love', 'cool', 'wink', 'party']) }
  ),
  item(
    'hands-pack',
    'emoji-pack',
    'Hands pack',
    'حزمة الأيدي',
    'Waves, thanks, and yes gestures for every chat.',
    'تلويح وشكر وإيماءات موافقة لكل محادثة.',
    140,
    { emojiIds: Object.freeze(['wave', 'ok', 'thumbsup', 'pray', 'strong', 'victory_hand']) }
  ),
  item(
    'sparkle-pack',
    'emoji-pack',
    'Sparkle pack',
    'حزمة البريق',
    'Stars, gifts, crowns, and a little celebration.',
    'نجوم وهدايا وتيجان ولمسة احتفال.',
    150,
    { emojiIds: Object.freeze(['sparkles', 'fire', 'star', 'rocket', 'gift', 'crown', 'gem', 'rainbow']) }
  ),

  item(
    'calm-pack',
    'sound-pack',
    'Calm pack',
    'حزمة الهدوء',
    'Soft chimes and bubbles for quiet moments.',
    'رنين خفيف وفقاعات للحظات هادئة.',
    160,
    { soundIds: Object.freeze(['chime', 'sparkle', 'bubble', 'dingdong']) }
  ),
  item(
    'game-pack',
    'sound-pack',
    'Game pack',
    'حزمة الألعاب',
    'Coins, power-ups, and victory sounds.',
    'عملات وقوى ونصر وحماس.',
    170,
    { soundIds: Object.freeze(['coin', 'powerup', 'levelup', 'victory']) }
  ),
  item(
    'party-pack',
    'sound-pack',
    'Party pack',
    'حزمة الحفلة',
    'Applause and celebration pops for happy rooms.',
    'تصفيق وفرقعات احتفال للغرف السعيدة.',
    180,
    { soundIds: Object.freeze(['achievement', 'success', 'pop', 'drum_clap']) }
  ),

  // Badges (v15.21): 19 official collectibles — 12 common, 4 rare, 2 epic,
  // 1 legendary (the rainbow badge was retired in v15.27). Buy once with
  // Hush Coins, equip next to your name; selling back pays half the price
  // paid and the same badge can never be bought again by that device.
  badgeItem('badge-star', 'common', 'Star badge', 'شارة النجمة', 'A friendly common star for your name.', 'نجمة شائعة وودودة بجانب اسمك.', 190, { icon: 'star', color: '#94a3b8', accent: '#cbd5e1' }),
  badgeItem('badge-heart', 'common', 'Heart badge', 'شارة القلب', 'A common heart that says plenty.', 'قلب شائع يقول الكثير.', 200, { icon: 'heart', color: '#f43f5e', accent: '#fda4af' }),
  badgeItem('badge-moon', 'common', 'Moon badge', 'شارة القمر', 'For quiet night owls.', 'لمحبي الليل الهادئ.', 210, { icon: 'moon', color: '#818cf8', accent: '#c7d2fe' }),
  badgeItem('badge-flower', 'common', 'Flower badge', 'شارة الزهرة', 'A soft common flower for calm profiles.', 'زهرة شائعة ناعمة للبروفايلات الهادئة.', 220, { icon: 'flower', color: '#f472b6', accent: '#fbcfe8' }),
  badgeItem('badge-coffee', 'common', 'Coffee badge', 'شارة القهوة', 'Powered by coffee, like all of us.', 'وقود القهوة، مثلنا جميعًا.', 230, { icon: 'coffee', color: '#b45309', accent: '#fcd34d' }),
  badgeItem('badge-ball', 'common', 'Ball badge', 'شارة الكرة', 'A common ball for match-day moods.', 'كرة شائعة لأجواء المباريات.', 240, { icon: 'ball', color: '#38bdf8', accent: '#bae6fd' }),
  badgeItem('badge-music', 'common', 'Music badge', 'شارة الموسيقى', 'For everyone who lives in a soundtrack.', 'لمن يعيش على أنغام الموسيقى.', 250, { icon: 'music', color: '#a78bfa', accent: '#ddd6fe' }),
  badgeItem('badge-gift', 'common', 'Gift badge', 'شارة الهدية', 'A small common gift, always unwrapped.', 'هدية صغيرة شائعة، دائمًا مفتوحة.', 260, { icon: 'gift', color: '#fb923c', accent: '#fed7aa' }),
  badgeItem('badge-dice', 'common', 'Dice badge', 'شارة النرد', 'Leave your luck next to your name.', 'اترك حظك بجانب اسمك.', 270, { icon: 'dice', color: '#34d399', accent: '#a7f3d0' }),
  badgeItem('badge-pizza', 'common', 'Pizza badge', 'شارة البيتزا', 'A common slice of pure joy.', 'شريحة شائعة من السعادة الخالصة.', 280, { icon: 'pizza', color: '#f59e0b', accent: '#fde68a' }),
  badgeItem('badge-game', 'common', 'Game badge', 'شارة الألعاب', 'For players in every room.', 'للاعبين في كل غرفة.', 290, { icon: 'game', color: '#60a5fa', accent: '#bfdbfe' }),
  badgeItem('badge-rocket', 'common', 'Rocket badge', 'شارة الصاروخ', 'A common launch straight from your name.', 'انطلاق شائع من اسمك مباشرة.', 300, { icon: 'rocket', color: '#f87171', accent: '#fecaca' }),

  badgeItem('badge-gem', 'rare', 'Gem badge', 'شارة الجوهرة', 'A rare gem that catches every eye.', 'جوهرة نادرة تلفت كل العيون.', 310, { icon: 'gem', color: '#22d3ee', accent: '#a5f3fc' }),
  badgeItem('badge-trophy', 'rare', 'Trophy badge', 'شارة الكأس', 'A rare trophy for room champions.', 'كأس نادر لأبطال الغرف.', 320, { icon: 'trophy', color: '#eab308', accent: '#fde68a' }),
  badgeItem('badge-fox', 'rare', 'Fox badge', 'شارة الثعلب', 'A rare fox — clever and quick.', 'ثعلب نادر — ذكي وسريع.', 330, { icon: 'fox', color: '#fb923c', accent: '#ffedd5' }),
  badgeItem('badge-ghost', 'rare', 'Ghost badge', 'شارة الشبح', 'A rare friendly ghost for late-night rooms.', 'شبح نادر وودود لغرف آخر الليل.', 340, { icon: 'ghost', color: '#c4b5fd', accent: '#ede9fe' }),
  badgeItem('badge-crown', 'epic', 'Crown badge', 'شارة التاج', 'An epic crown for whoever runs the room.', 'تاج ملحمي لمن يدير الغرفة.', 360, { icon: 'crown', color: '#f59e0b', accent: '#fde68a' }),
  badgeItem('badge-fire', 'epic', 'Fire badge', 'شارة النار', 'An epic flame that never cools down.', 'شعلة ملحمية لا تبرد أبدًا.', 370, { icon: 'fire', color: '#ef4444', accent: '#fdba74' }),

  badgeItem('badge-legend', 'legendary', 'Legend badge', 'شارة الأسطورة', 'The legendary glowstar — one badge, worn by few.', 'وهج الأسطورة — شارة واحدة يرتديها القليلون.', 380, { icon: 'glowstar', color: '#eab308', accent: '#fde68a' })
]);

export function isStoreType(value) {
  return STORE_TYPE_IDS.has(String(value || ''));
}

export function isStoreItemId(value) {
  return STORE_ITEM_ID_RE.test(String(value || ''));
}

export function getStoreCatalogItem(itemId) {
  const id = String(itemId || '');
  return STORE_CATALOG.find((entry) => entry.id === id) || null;
}

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const HEX_RE = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const GLOW_RE = /^rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)$/i;
const GRADIENT_RE = /^(?:linear|radial)-gradient\([#a-z0-9\s.,%()-]+\)$/i;
// v15.9 designer vocabularies — anything outside these lists is dropped.
// v15.10 deepens the layers: bounce/waves motion+pattern and an explicit
// border style can now combine with color/accent/glow/gradient/font.
// v15.22 deepens the visuals further: glow/wiggle animations, bubbles/
// confetti patterns, ridge/groove borders and a handwritten name font.
// v15.27 adds sway/twinkle motion, rays/stars patterns, an outset border,
// condensed/spaced name fonts and a text-shadow axis (soft/hard/neon).
export const STORE_ANIMATIONS = Object.freeze(['none', 'pulse', 'shine', 'spin', 'float', 'bounce', 'glow', 'wiggle', 'sway', 'twinkle']);
export const STORE_PATTERNS = Object.freeze(['none', 'dots', 'stripes', 'grid', 'sparkle', 'waves', 'bubbles', 'confetti', 'rays', 'stars']);
export const STORE_BORDERS = Object.freeze(['none', 'solid', 'double', 'dashed', 'dotted', 'ridge', 'groove', 'outset']);
export const STORE_FONTS = Object.freeze(['inherit', 'bold', 'rounded', 'mono', 'serif', 'handwritten', 'condensed', 'spaced']);
export const STORE_SHADOWS = Object.freeze(['none', 'soft', 'hard', 'neon']);

/**
 * v15.22 contrast guard: sRGB relative luminance of a hex color (the RGB
 * part of an 6/8-digit hex), or null when the value is not a hex color.
 */
export function colorRelativeLuminance(value) {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/i.exec(String(value || '').trim());
  if (!match) return null;
  const channel = (hex) => {
    const srgb = parseInt(hex, 16) / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(match[1]) + 0.7152 * channel(match[2]) + 0.0722 * channel(match[3]);
}

/** True for hex colors so close to white they would vanish as name text. */
export function isNearWhiteColor(value) {
  const luminance = colorRelativeLuminance(value);
  return luminance !== null && luminance >= 0.97;
}
const STORE_ANIMATION_SET = new Set(STORE_ANIMATIONS);
const STORE_PATTERN_SET = new Set(STORE_PATTERNS);
const STORE_BORDER_SET = new Set(STORE_BORDERS);
const STORE_FONT_SET = new Set(STORE_FONTS);
const STORE_SHADOW_SET = new Set(STORE_SHADOWS);

function cleanPayload(type, payload) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  if (type === 'badge') {
    // v15.21: badges carry a validated rarity tier + one whitelisted site
    // emoji icon; colors follow the same hex rules as every other type.
    const clean = { rarity: cleanBadgeRarity(source.rarity, 'common') };
    const icon = String(source.icon || '');
    if (BADGE_ICON_SET.has(icon) && CUSTOM_EMOJI_SET.has(icon)) clean.icon = icon;
    for (const key of ['color', 'accent']) {
      if (typeof source[key] === 'string' && HEX_RE.test(source[key].trim())) clean[key] = source[key].trim();
    }
    return clean;
  }
  if (type === 'emoji-pack') {
    return {
      emojiIds: [...new Set((Array.isArray(source.emojiIds) ? source.emojiIds : [])
        .map(String)
        .filter((id) => CUSTOM_EMOJI_SET.has(id)))]
        .slice(0, 24)
    };
  }
  if (type === 'sound-pack') {
    return {
      soundIds: [...new Set((Array.isArray(source.soundIds) ? source.soundIds : [])
        .map(String)
        .filter((id) => SOUNDBOARD_SET.has(id)))]
        .slice(0, 24)
    };
  }
  const clean = {};
  for (const key of ['color', 'accent', 'wash', 'color2', 'color3']) {
    if (typeof source[key] === 'string' && HEX_RE.test(source[key].trim())) clean[key] = source[key].trim();
  }
  if (typeof source.glow === 'string' && GLOW_RE.test(source.glow.trim())) clean.glow = source.glow.trim();
  if (typeof source.background === 'string'
    && GRADIENT_RE.test(source.background.trim())
    && !/url\s*\(|expression|javascript:/i.test(source.background)) {
    clean.background = source.background.trim();
  }
  if (typeof source.secondary === 'string' && HEX_RE.test(source.secondary.trim())) clean.secondary = source.secondary.trim();
  if (STORE_ANIMATION_SET.has(String(source.animation || ''))) clean.animation = String(source.animation);
  if (STORE_PATTERN_SET.has(String(source.pattern || ''))) clean.pattern = String(source.pattern);
  if (STORE_BORDER_SET.has(String(source.border || ''))) clean.border = String(source.border);
  if (STORE_FONT_SET.has(String(source.font || ''))) clean.font = String(source.font);
  // v15.27: text-shadow preset for name designs (soft/hard/neon).
  if (STORE_SHADOW_SET.has(String(source.shadow || ''))) clean.shadow = String(source.shadow);
  // v15.22 contrast guard: a near-white name color (primary or any gradient
  // stop) would disappear on the app's light surfaces, so it is dropped —
  // the name then simply falls back to the default ink color.
  if (type === 'name-color') {
    for (const key of ['color', 'color2', 'color3', 'secondary']) {
      if (clean[key] && isNearWhiteColor(clean[key])) delete clean[key];
    }
  }
  return clean;
}

/** v15.9: clamp a coin price to the safe range (0 = free). */
export function cleanPriceCoins(value) {
  const n = Math.trunc(Number(value ?? 0));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 999);
}

const DEVICE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

/**
 * Validate a designer publish request into a catalog item (v15.9).
 * Returns { item } or throws an Error with a stable .code.
 */
export function buildDesignerItem(input, designerDeviceId) {
  const fail = (code, message) => {
    const error = new Error(message);
    error.code = code;
    throw error;
  };
  const source = input && typeof input === 'object' ? input : {};
  const id = String(source.id || '').trim();
  const type = String(source.type || '');
  if (!isStoreItemId(id)) fail('invalid-item', 'Pick a short item id like my-_frame.');
  if (!isStoreType(type)) fail('invalid-type', 'Pick a valid design type.');
  // v15.21: badges are official-only collectibles with store-managed
  // rarity pricing and one-time sell-back; designers cannot mint them.
  if (type === 'badge') fail('invalid-type', 'Badges are official Hush items and cannot be designer-published.');
  const nameEn = cleanText(source.nameEn ?? source.name_en ?? source.name, 80);
  if (!nameEn) fail('invalid-item', 'Give your design a name.');
  const priceCoins = cleanPriceCoins(source.priceCoins ?? source.price_coins);
  const price = priceCoins > 0 ? 'coins' : 'free';
  if (source.price === 'coins' && priceCoins < 1) fail('invalid-price', 'Coin items need a price of at least 1 coin.');
  const payload = cleanPayload(type, source.payload);
  if (type === 'emoji-pack' && !payload.emojiIds?.length) fail('invalid-payload', 'Pick at least one emoji for the pack.');
  if (type === 'sound-pack' && !payload.soundIds?.length) fail('invalid-payload', 'Pick at least one sound for the pack.');
  const designer = DEVICE_ID_RE.test(String(designerDeviceId || '')) ? String(designerDeviceId) : '';
  if (!designer) fail('invalid-device', 'A valid device id is required.');
  return Object.freeze({
    id,
    type,
    nameEn,
    nameAr: cleanText(source.nameAr ?? source.name_ar, 80) || nameEn,
    descriptionEn: cleanText(source.descriptionEn ?? source.description_en, 180),
    descriptionAr: cleanText(source.descriptionAr ?? source.description_ar, 180),
    price,
    priceCoins,
    designerDeviceId: designer,
    salesCount: 0,
    sortOrder: Number.isFinite(Number(source.sortOrder)) ? Math.trunc(Number(source.sortOrder)) : 10000,
    payload: Object.freeze(payload)
  });
}

/**
 * Normalize one catalog row (seed code, Supabase row, or local JSON file)
 * into the public store item shape. Unknown/unsafe rows return null.
 */
export function normalizeStoreCatalogItem(row) {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || '');
  const type = String(row.type || '');
  if (!isStoreItemId(id) || !isStoreType(type)) return null;
  // v15.27: retired items (badge-rainbow) vanish from every catalog source.
  if (RETIRED_STORE_ITEM_SET.has(id)) return null;
  const payload = cleanPayload(type, row.payload);
  // v15.9: only a well-formed coins price is honored; anything else
  // (including legacy 'paid' rows) stays free with 0 coins.
  let priceCoins = cleanPriceCoins(row.priceCoins ?? row.price_coins);
  // v15.21: a badge row without a price falls back to its rarity tier price.
  if (type === 'badge' && priceCoins <= 0) priceCoins = BADGE_RARITIES[payload.rarity].priceCoins;
  const price = (String(row.price || 'free') === 'coins' || type === 'badge') && priceCoins > 0 ? 'coins' : 'free';
  const designerRaw = String(row.designerDeviceId ?? row.designer_device_id ?? '');
  return {
    id,
    type,
    nameEn: cleanText(row.nameEn ?? row.name_en, 80),
    nameAr: cleanText(row.nameAr ?? row.name_ar, 80),
    descriptionEn: cleanText(row.descriptionEn ?? row.description_en, 180),
    descriptionAr: cleanText(row.descriptionAr ?? row.description_ar, 180),
    price,
    priceCoins: price === 'coins' ? priceCoins : 0,
    designerDeviceId: DEVICE_ID_RE.test(designerRaw) ? designerRaw : '',
    salesCount: Math.max(0, Math.trunc(Number(row.salesCount ?? row.sales_count) || 0)),
    sortOrder: Number.isFinite(Number(row.sortOrder ?? row.sort_order)) ? Number(row.sortOrder ?? row.sort_order) : 0,
    payload
  };
}

export function sortedStoreCatalog(items) {
  return [...items].sort((a, b) => (a.sortOrder - b.sortOrder) || a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
}
