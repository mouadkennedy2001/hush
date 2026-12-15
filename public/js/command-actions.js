/**
 * Client-side slash-command actions (v15.4).
 *
 * Some commands act on YOUR device only: microphone/camera/screen/hand,
 * deafen, focus, theme, text size, language, chat search, copy, export,
 * and (in rooms) pin. They are intercepted in the composer before anything
 * is sent, so they also work in encrypted chats and while the socket is
 * reconnecting. The same action objects can arrive in a `room:command` /
 * `server:command` ack and are applied through applyClientCommandAction.
 *
 * Page-specific effects (media toggles, search, pin, transcript export)
 * are injected as deps by room.js / server.js; theme, text size and
 * language use the shared settings modules directly.
 */

import { parseLocalCommand } from './chat-commands.js';
import { setThemeMode, getThemeMode } from './theme.js';
import { updateSettings } from './settings.js';
import { setLanguage, getLanguage } from './i18n.js';

const ACTION_ALIASES = Object.freeze({
  mute: 'mic',
  camera: 'cam',
  video: 'cam',
  share: 'screen',
  raise: 'hand',
  deaf: 'deafen',
  dark: 'night',
  light: 'day',
  bigtext: 'large',
  language: 'lang',
  grep: 'search',
  clip: 'copy',
  download: 'export',
  keyrequest: 'requestkey',
  getkey: 'requestkey'
});

export const CLIENT_ACTION_NAMES = Object.freeze(new Set([
  'mic', 'cam', 'screen', 'hand', 'deafen', 'focus',
  'night', 'day', 'large', 'small', 'lang',
  'pin', 'unpin', 'search', 'copy', 'export', 'requestkey'
]));

function pick(en, ar) {
  return getLanguage() === 'ar' ? ar : en;
}

function buildAction(name, argument) {
  switch (name) {
    case 'mic':
    case 'cam':
    case 'screen':
    case 'hand':
    case 'deafen':
    case 'focus':
      return { name };
    case 'night': return { name: 'theme', value: 'dark' };
    case 'day': return { name: 'theme', value: 'light' };
    case 'large': return { name: 'fontsize', value: 'large' };
    case 'small': return { name: 'fontsize', value: 'small' };
    case 'lang': {
      const wanted = String(argument || '').toLowerCase();
      const value = wanted.startsWith('ar') || wanted.includes('عرب')
        ? 'ar'
        : (wanted.startsWith('en') || wanted.includes('eng') ? 'en' : 'toggle');
      return { name: 'lang', value };
    }
    case 'pin': return { name: 'pin', messageId: '' };
    case 'unpin': return { name: 'unpin' };
    case 'search': return { name: 'search', query: String(argument || '').trim().slice(0, 120) };
    case 'copy': return { name: 'copy', text: '' };
    case 'export': return { name: 'export' };
    case 'requestkey': return { name: 'requestkey' };
    default: return null;
  }
}

/**
 * Parse composer text into a local client action, or null when the text is
 * not one of the device-local commands.
 */
export function parseClientActionCommand(text) {
  const parsed = parseLocalCommand(text);
  if (!parsed) return null;
  const canonical = ACTION_ALIASES[parsed.name] || parsed.name;
  if (!CLIENT_ACTION_NAMES.has(canonical)) return null;
  return { name: canonical, argument: parsed.argument, action: buildAction(canonical, parsed.argument) };
}

async function copyToClipboard(value) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* fall through to the textarea path */ }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function unavailable(name) {
  return {
    ok: false,
    message: pick(
      `/${name} is not available in this view. Try it in a room.`,
      `/${name} غير متاح في هذا العرض. جرّبه في غرفة.`
    )
  };
}

/**
 * Apply one client action. `action` is the object built by
 * parseClientActionCommand (or echoed by the server ack).
 * `deps` are the page-provided effects; missing deps degrade to a notice.
 * Always resolves to { ok, message } with a localized confirmation.
 */
export async function applyClientCommandAction(action, deps = {}) {
  if (!action || typeof action !== 'object') return unavailable('command');
  try {
    switch (action.name) {
      case 'mic':
        if (!deps.toggleMic) return unavailable('mic');
        await deps.toggleMic();
        return { ok: true, message: pick('Microphone toggled.', 'تم تبديل الميكروفون.') };
      case 'cam':
        if (!deps.toggleCamera) return unavailable('cam');
        await deps.toggleCamera();
        return { ok: true, message: pick('Camera toggled.', 'تم تبديل الكاميرا.') };
      case 'screen':
        if (!deps.toggleScreen) return unavailable('screen');
        await deps.toggleScreen();
        return { ok: true, message: pick('Screen sharing toggled.', 'تم تبديل مشاركة الشاشة.') };
      case 'hand':
        if (!deps.toggleHand) return unavailable('hand');
        await deps.toggleHand();
        return { ok: true, message: pick('Hand toggled.', 'تم تبديل رفع اليد.') };
      case 'deafen':
        if (!deps.toggleDeafen) return unavailable('deafen');
        await deps.toggleDeafen();
        return { ok: true, message: pick('Deafen toggled.', 'تم تبديل كتم السماعات.') };
      case 'focus':
        if (!deps.toggleFocus) return unavailable('focus');
        await deps.toggleFocus();
        return { ok: true, message: pick('Focus mode toggled.', 'تم تبديل وضع التركيز.') };
      case 'theme':
        setThemeMode(action.value === 'dark' ? 'dark' : 'light');
        return {
          ok: true,
          message: action.value === 'dark'
            ? pick('Dark theme on.', 'السمة الداكنة مفعّلة.')
            : pick('Light theme on.', 'السمة الفاتحة مفعّلة.')
        };
      case 'fontsize':
        updateSettings({ fontsize: action.value === 'small' ? 'small' : 'large' });
        return {
          ok: true,
          message: action.value === 'small'
            ? pick('Small text on.', 'الخط الصغير مفعّل.')
            : pick('Large comfortable text on.', 'الخط الكبير المريح مفعّل.')
        };
      case 'lang': {
        const next = action.value === 'ar' || action.value === 'en'
          ? action.value
          : (getLanguage() === 'ar' ? 'en' : 'ar');
        setLanguage(next);
        return {
          ok: true,
          message: next === 'ar' ? 'تم التبديل إلى العربية.' : 'Switched to English.'
        };
      }
      case 'pin': {
        if (!deps.pin) return unavailable('pin');
        const messageId = String(action.messageId || deps.getReplyId?.() || '');
        if (!messageId) {
          return {
            ok: false,
            message: pick('Reply to a message first, then use /pin.', 'رد على رسالة أولًا ثم استخدم /pin.')
          };
        }
        await deps.pin(messageId);
        return { ok: true, message: pick('Message pinned.', 'تم تثبيت الرسالة.') };
      }
      case 'unpin':
        if (!deps.unpin) return unavailable('unpin');
        await deps.unpin();
        return { ok: true, message: pick('Pinned message removed.', 'أُزيلت الرسالة المثبتة.') };
      case 'search': {
        if (!deps.search) return unavailable('search');
        await deps.search(String(action.query || ''));
        return {
          ok: true,
          message: action.query
            ? pick(`Searching for "${action.query}".`, `جارٍ البحث عن "${action.query}".`)
            : pick('Chat search opened.', 'فُتح بحث المحادثة.')
        };
      }
      case 'copy': {
        const text = String(action.text || deps.getCopyText?.() || '');
        if (!text) {
          return {
            ok: false,
            message: pick('Nothing to copy yet — reply to a message or send one first.', 'لا يوجد شيء للنسخ بعد — رد على رسالة أو أرسل واحدة أولًا.')
          };
        }
        const ok = await copyToClipboard(text.slice(0, 4000));
        return {
          ok,
          message: ok
            ? pick('Copied to your clipboard.', 'نُسخ إلى حافظتك.')
            : pick('Copy was blocked by the browser.', 'حظر المتصفح النسخ.')
        };
      }
      case 'export':
        if (!deps.exportTranscript) return unavailable('export');
        await deps.exportTranscript();
        return { ok: true, message: pick('Chat exported as a text file.', 'صُدّرت المحادثة كملف نصي.') };
      case 'requestkey': {
        if (!deps.requestKey) return unavailable('requestkey');
        const code = await deps.requestKey();
        const messages = {
          requested: pick('Key request sent. Waiting for approval…', 'أُرسل طلب المفتاح. بانتظار الموافقة…'),
          'already-unlocked': pick('You already have the encryption key.', 'لديك مفتاح التشفير بالفعل.'),
          'not-encrypted': pick('Encryption is not enabled here — no key needed.', 'التشفير غير مفعّل هنا — لا حاجة لأي مفتاح.'),
          unavailable: pick('No host or key holder is available right now.', 'لا يوجد مضيف أو صاحب مفتاح متاح الآن.')
        };
        return { ok: code === 'requested' || code === 'already-unlocked', message: messages[code] || messages.unavailable };
      }
      default:
        return unavailable(String(action.name || 'command'));
    }
  } catch {
    return {
      ok: false,
      message: pick('That action could not be completed.', 'تعذّر إكمال هذا الإجراء.')
    };
  }
}

export { buildAction, getThemeMode };

export default { parseClientActionCommand, applyClientCommandAction, CLIENT_ACTION_NAMES };
