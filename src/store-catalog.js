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
  Object.freeze({ id: 'sound-pack', nameEn: 'Sound packs', nameAr: 'حزم الأصوات' })
]);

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
    sortOrder,
    payload: Object.freeze(payload)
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
  )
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

function cleanPayload(type, payload) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  if (type === 'emoji-pack') {
    return {
      emojiIds: (Array.isArray(source.emojiIds) ? source.emojiIds : [])
        .map(String)
        .filter((id) => CUSTOM_EMOJI_SET.has(id))
        .slice(0, 24)
    };
  }
  if (type === 'sound-pack') {
    return {
      soundIds: (Array.isArray(source.soundIds) ? source.soundIds : [])
        .map(String)
        .filter((id) => SOUNDBOARD_SET.has(id))
        .slice(0, 24)
    };
  }
  const clean = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/i.test(key) && value.length <= 240) {
      clean[key] = value;
    }
  }
  return clean;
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
  return {
    id,
    type,
    nameEn: cleanText(row.nameEn ?? row.name_en, 80),
    nameAr: cleanText(row.nameAr ?? row.name_ar, 80),
    descriptionEn: cleanText(row.descriptionEn ?? row.description_en, 180),
    descriptionAr: cleanText(row.descriptionAr ?? row.description_ar, 180),
    price: 'free',
    sortOrder: Number.isFinite(Number(row.sortOrder ?? row.sort_order)) ? Number(row.sortOrder ?? row.sort_order) : 0,
    payload: cleanPayload(type, row.payload)
  };
}

export function sortedStoreCatalog(items) {
  return [...items].sort((a, b) => (a.sortOrder - b.sortOrder) || a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
}
