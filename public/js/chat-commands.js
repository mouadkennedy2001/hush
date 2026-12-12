/**
 * Local slash-command fallback (v15.2).
 *
 * The realtime server executes the full command catalog for plaintext chat
 * (rooms + servers). Two cases still need the browser:
 * 1. `/clear` is inherently local — it must never delete anything for others.
 * 2. encrypted rooms/servers: the server only receives ciphertext, so it
 *    cannot parse a command. These helpers give a safe, bilingual fallback
 *    instead of shouting the command into the encrypted void.
 *
 * No imports, no storage, no DOM: the caller owns the UI side effects.
 */

const HELP = Object.freeze([
  { name: 'help', usage: '/help', en: 'Show every command.', ar: 'اعرض كل الأوامر.' },
  { name: 'clear', usage: '/clear', en: 'Clear your own chat view only.', ar: 'امسح عرض المحادثة لديك فقط.' },
  { name: 'me', usage: '/me <action>', en: 'Send an action in the third person.', ar: 'أرسل فعلًا بصيغة الغائب.' },
  { name: 'shrug', usage: '/shrug [text]', en: 'Append the classic shrug.', ar: 'أضف تعبير اللامبالاة الشهير.' },
  { name: 'play', usage: '/play <url>', en: 'Share a safe media link (server-side, unencrypted rooms only).', ar: 'شارك رابط وسائط آمنًا (عبر الخادم، في الغرف غير المشفّرة فقط).' }
]);

export const LOCAL_COMMAND_HELP = HELP;
const UNSAFE = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function pick(lang, en, ar) {
  return String(lang).toLowerCase().startsWith('ar') ? ar : en;
}

function clean(value, max = 280) {
  return String(value ?? '').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function parseLocalCommand(text) {
  const match = String(text ?? '').trim().match(/^\/([a-z0-9]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  return { name: match[1].toLowerCase(), argument: (match[2] || '').trim() };
}

export function localCommandHelp(scope = 'room', lang = 'en') {
  const place = scope === 'server'
    ? pick(lang, 'Server', 'السيرفر')
    : pick(lang, 'Room', 'الغرفة');
  return [
    pick(lang, `Hush commands (${place}):`, `أوامر Hush (${place}):`),
    ...HELP.map((command) => `${command.usage} — ${pick(lang, command.en, command.ar)}`),
    pick(lang, 'Tip: /help <command> also works in plaintext chats.', 'تلميح: /help <أمر> يعمل أيضًا في المحادثات غير المشفّرة.')
  ].join('\n');
}

/**
 * @param {object} input
 * @param {string} input.text raw composer text
 * @param {'room'|'server'} input.scope
 * @param {string} input.lang
 * @param {string} input.selfName
 * @param {boolean} input.localOnly encrypted chat (server cannot parse commands)
 * @param {function} [input.clear] clears the local view
 * @param {function} [input.notice] shows a local notice
 * @returns {{handled: boolean, text?: string, cleared?: boolean, notice?: string}}
 */
export function handleLocalCommand({
  text,
  scope = 'room',
  lang = 'en',
  selfName = 'Guest',
  localOnly = false,
  clear = null,
  notice = null
} = {}) {
  const parsed = parseLocalCommand(text);
  if (!parsed) return { handled: false };
  const { name, argument } = parsed;
  const name_ = name === 'commands' ? 'help' : name === 'emote' ? 'me' : name;
  const show = (message) => {
    try { notice?.(message); } catch { /* caller issue; never break the composer */ }
    return { handled: true, notice: message };
  };

  if (name_ === 'clear') {
    try { clear?.(); } catch { /* ignore */ }
    return { handled: true, cleared: true };
  }
  if (name_ === 'help') {
    return show(localCommandHelp(scope, lang));
  }
  if (name_ === 'me') {
    if (!argument) return show(pick(lang, 'Usage: /me <action>', 'الاستخدام: /me <فعل>'));
    return { handled: true, text: `${clean(selfName, 32) || 'Guest'} ${clean(argument)}` };
  }
  if (name_ === 'shrug') {
    return { handled: true, text: [clean(argument, 260), '¯\\_(ツ)_/¯'].filter(Boolean).join(' ') };
  }
  if (localOnly) {
    // The server sees ciphertext only. Explain instead of silently sending a
    // message that looks like a broken command to everyone.
    return show([
      pick(lang, 'Encryption is on, so this command cannot run on the server.', 'التشفير مفعّل، لذا لا يمكن تنفيذ هذا الأمر على الخادم.'),
      localCommandHelp(scope, lang)
    ].join('\n'));
  }
  // Plaintext chat: let the realtime command engine answer with full data.
  return { handled: false, text };
}

export default {
  LOCAL_COMMAND_HELP,
  parseLocalCommand,
  localCommandHelp,
  handleLocalCommand
};
