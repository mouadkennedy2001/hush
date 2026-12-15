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
  { name: 'play', usage: '/play <url>', en: 'Share a safe media link (server-side, unencrypted rooms only).', ar: 'شارك رابط وسائط آمنًا (عبر الخادم، في الغرف غير المشفّرة فقط).' },
  { name: 'requestkey', usage: '/requestkey', en: 'Ask the host or a key holder to share the encryption key with you securely.', ar: 'اطلب من المضيف أو صاحب المفتاح مشاركة مفتاح التشفير معك بأمان.' }
]);

export const LOCAL_COMMAND_HELP = HELP;

/**
 * Full client-side catalog used by the composer autocomplete (v15.3).
 * Mirrors src/commands.js — names, aliases and usages must stay in sync
 * (tests/v153-sfu-play.test.js enforces parity with the server catalog).
 */
export const COMMAND_SUGGESTIONS = Object.freeze([
  { name: 'help', aliases: ['commands', 'commander'], usage: '/help [command]', en: 'Show every command.', ar: 'اعرض كل الأوامر.' },
  { name: 'play', aliases: [], usage: '/play <url>', en: 'Play a YouTube link or a replied-to file as camera + sound.', ar: 'شغّل يوتيوب أو ملفًا ترد عليه ككاميرا + صوت.' },
  { name: 'me', aliases: ['emote'], usage: '/me <action>', en: 'Send an action in the third person.', ar: 'أرسل فعلًا بصيغة الغائب.' },
  { name: 'shrug', aliases: [], usage: '/shrug [text]', en: 'Append the classic shrug.', ar: 'أضف تعبير اللامبالاة الشهير.' },
  { name: 'roll', aliases: ['dice'], usage: '/roll [2d6]', en: 'Roll dice with animation.', ar: 'ارمِ النرد مع رسوم متحركة.' },
  { name: 'flip', aliases: ['coin'], usage: '/flip', en: 'Flip a coin with animation.', ar: 'اقلب عملة مع رسوم متحركة.' },
  { name: '8ball', aliases: ['eightball'], usage: '/8ball <question>', en: 'Ask the magic 8-ball.', ar: 'اسأل الكرة السحرية.' },
  { name: 'time', aliases: ['date'], usage: '/time', en: 'Show the server time (UTC).', ar: 'اعرض وقت الخادم.' },
  { name: 'ping', aliases: ['pong'], usage: '/ping', en: 'Check the realtime link.', ar: 'تحقق من الاتصال.' },
  { name: 'stats', aliases: ['serverinfo', 'roominfo'], usage: '/stats', en: 'Show room/server statistics.', ar: 'اعرض إحصاءات المكان.' },
  { name: 'who', aliases: ['online', 'users'], usage: '/who', en: 'List who is here now.', ar: 'اعرض الموجودين الآن.' },
  { name: 'whois', aliases: ['find'], usage: '/whois <name>', en: 'Find a person by name.', ar: 'ابحث عن شخص باسمه.' },
  { name: 'guard', aliases: ['protection'], usage: '/guard', en: 'Show Hush Guard status.', ar: 'اعرض حالة Hush Guard.' },
  { name: 'audit', aliases: ['logs'], usage: '/audit [count]', en: 'Show latest audit events (staff).', ar: 'اعرض أحداث السجل (للمشرفين).' },
  { name: 'invite', aliases: ['link'], usage: '/invite', en: 'Show invite link/code.', ar: 'اعرض رابط/رمز الدعوة.' },
  { name: 'poll', aliases: ['vote'], usage: '/poll <q> | a | b', en: 'Post a numbered poll.', ar: 'انشر استطلاعًا مرقّمًا.' },
  { name: 'remind', aliases: ['reminder'], usage: '/remind <10m|2h|1d> <text>', en: 'Ask Hush Guard to remind everyone.', ar: 'اطلب تذكيرًا للجميع لاحقًا.' },
  { name: 'clear', aliases: ['cls'], usage: '/clear', en: 'Clear your own view only.', ar: 'امسح عرضك فقط.' },
  { name: 'version', aliases: ['about'], usage: '/version', en: 'Show the Hush version.', ar: 'اعرض إصدار Hush.' },
  { name: 'joke', aliases: ['funny'], usage: '/joke', en: 'Tell a random joke.', ar: 'احكِ نكتة عشوائية.' },
  { name: 'quote', aliases: [], usage: '/quote', en: 'Share a random quote.', ar: 'شارك اقتباسًا عشوائيًا.' },
  { name: 'calc', aliases: ['math'], usage: '/calc <2+3*4>', en: 'Calculate an expression.', ar: 'احسب تعبيرًا.' },
  { name: 'afk', aliases: ['away'], usage: '/afk [reason]', en: 'Tell everyone you are away.', ar: 'أخبر الجميع أنك غائب.' },
  { name: 'mood', aliases: ['feeling'], usage: '/mood <how you feel>', en: 'Share how you feel.', ar: 'شارك شعورك.' },
  { name: 'now', aliases: ['datetime'], usage: '/now', en: 'Show the current date and time (UTC).', ar: 'اعرض التاريخ والوقت الحالي (UTC).' },
  { name: 'mic', aliases: ['mute'], usage: '/mic', en: 'Toggle your microphone.', ar: 'شغّل/أوقف الميكروفون لديك.' },
  { name: 'cam', aliases: ['camera', 'video'], usage: '/cam', en: 'Toggle your camera.', ar: 'شغّل/أوقف الكاميرا لديك.' },
  { name: 'screen', aliases: ['share'], usage: '/screen', en: 'Start or stop sharing your screen.', ar: 'ابدأ/أوقف مشاركة شاشتك.' },
  { name: 'hand', aliases: ['raise'], usage: '/hand', en: 'Raise or lower your hand.', ar: 'ارفع/أنزل يدك.' },
  { name: 'deafen', aliases: ['deaf'], usage: '/deafen', en: 'Deafen or undeafen everyone for you.', ar: 'اكتم صوت الجميع لديك أو أعد تشغيله.' },
  { name: 'focus', aliases: [], usage: '/focus', en: 'Toggle focus mode.', ar: 'فعّل/عطّل وضع التركيز.' },
  { name: 'night', aliases: ['dark'], usage: '/night', en: 'Switch to the dark theme.', ar: 'بدّل إلى السمة الداكنة.' },
  { name: 'day', aliases: ['light'], usage: '/day', en: 'Switch to the light theme.', ar: 'بدّل إلى السمة الفاتحة.' },
  { name: 'large', aliases: ['bigtext'], usage: '/large', en: 'Use large text.', ar: 'استخدم خطًا كبيرًا.' },
  { name: 'small', aliases: [], usage: '/small', en: 'Use small text.', ar: 'استخدم خطًا صغيرًا.' },
  { name: 'lang', aliases: ['language'], usage: '/lang [ar|en]', en: 'Switch interface language.', ar: 'بدّل لغة الواجهة.' },
  { name: 'pin', aliases: [], usage: '/pin (reply to a message first)', en: 'Pin the replied-to message.', ar: 'ثبّت الرسالة المُرَدّ عليها.' },
  { name: 'unpin', aliases: [], usage: '/unpin', en: 'Remove the pinned message.', ar: 'أزل الرسالة المثبتة.' },
  { name: 'search', aliases: ['grep'], usage: '/search <text>', en: 'Search the chat for text.', ar: 'ابحث في المحادثة عن نص.' },
  { name: 'copy', aliases: ['clip'], usage: '/copy (reply to a message, or copies the last one)', en: 'Copy a message to your clipboard.', ar: 'انسخ رسالة إلى الحافظة.' },
  { name: 'export', aliases: ['download'], usage: '/export', en: 'Download this chat as a text file.', ar: 'نزّل هذه المحادثة كملف نصي.' },
  { name: 'requestkey', aliases: ['keyrequest', 'getkey'], usage: '/requestkey', en: 'Ask the host (room) or a key holder (server) to share the encryption key over a secure WebRTC channel.', ar: 'اطلب من المضيف (غرفة) أو صاحب المفتاح (سيرفر) مشاركة مفتاح التشفير عبر قناة WebRTC آمنة.' }
]);

function isSubsequenceOf(needle, haystack) {
  let at = 0;
  for (const ch of haystack) {
    if (ch === needle[at]) at += 1;
    if (at >= needle.length) return true;
  }
  return at >= needle.length;
}

/**
 * Autocomplete matches for a typed `/prefix` (no space typed yet).
 * Ranked tiers (v15.6): exact name/alias, prefix, substring, then fuzzy
 * letter sequences — so sloppy typing still finds the command.
 */
export function suggestCommands(prefix = '') {
  const needle = String(prefix).toLowerCase().replace(/^\//, '');
  if (!needle) return [...COMMAND_SUGGESTIONS];
  const tier = (command) => {
    const name = command.name.toLowerCase();
    const aliases = (command.aliases || []).map((alias) => String(alias).toLowerCase());
    if (name === needle || aliases.includes(needle)) return 0;
    if (name.startsWith(needle)) return 1;
    if (aliases.some((alias) => alias.startsWith(needle))) return 2;
    if (name.includes(needle)) return 3;
    if (aliases.some((alias) => alias.includes(needle))) return 4;
    if (isSubsequenceOf(needle, name) || aliases.some((alias) => isSubsequenceOf(needle, alias))) return 5;
    return -1;
  };
  return COMMAND_SUGGESTIONS
    .map((command, order) => ({ command, order, tier: tier(command) }))
    .filter((entry) => entry.tier >= 0)
    .sort((a, b) => (a.tier - b.tier) || (a.order - b.order))
    .map((entry) => entry.command);
}

export function suggestionSummary(command, lang = 'en') {
  return String(lang).toLowerCase().startsWith('ar') ? command.ar : command.en;
}
const JOKES = Object.freeze([
  'Why did the scarecrow win an award? Because he was outstanding in his field.',
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  'What do you call a fish without eyes? A fsh.',
  'Why did the bicycle fall over? It was two-tired.'
]);
const JOKES_AR = Object.freeze([
  'لماذا ذهب الكمبيوتر إلى الطبيب؟ لأنه أصيب بفيروس!',
  'ما هو الشيء الذي له أسنان ولا يعض؟ المشط.',
  'ماذا قال القمر للأرض؟ أنت تنيرين حياتي.',
  'ما الذي يمشي ويقف في نفس الوقت؟ الساعة.'
]);
const QUOTES = Object.freeze([
  'The best way to predict the future is to create it. — Peter Drucker',
  'Stay hungry, stay foolish. — Steve Jobs',
  'What we think, we become. — Buddha'
]);
const QUOTES_AR = Object.freeze([
  'أفضل طريقة للتنبؤ بالمستقبل هي صنعه. — بيتر دراكر',
  'ابقَ جائعًا للمعرفة، وابقَ أحمقًا بما يكفي لتجرّب. — ستيف جوبز',
  'ما نفكر فيه، نصبحه. — بوذا'
]);

/** Safe arithmetic evaluator for the local fallback (no eval). */
export function evaluateExpression(input) {
  const raw = String(input ?? '').trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/×|x/gi, '*').replace(/÷/g, '/').replace(/,/g, '.');
  if (!raw || raw.length > 120 || /[^0-9.+\-*/%() ]/.test(raw)) return null;
  const tokens = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === ' ') { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i; let dot = false;
      while (j < raw.length && /[0-9.]/.test(raw[j])) {
        if (raw[j] === '.') { if (dot) return null; dot = true; }
        j += 1;
      }
      const value = Number(raw.slice(i, j));
      if (!Number.isFinite(value)) return null;
      tokens.push(value); i = j; continue;
    }
    tokens.push(ch); i += 1;
  }
  let pos = 0;
  const peek = () => tokens[pos];
  function expr() {
    let v = term();
    while (peek() === '+' || peek() === '-') { const op = tokens[pos++]; const r = term(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  function term() {
    let v = factor();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = tokens[pos++]; const r = factor();
      if ((op === '/' || op === '%') && r === 0) throw new Error('div0');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  function factor() {
    const tok = tokens[pos];
    if (tok === undefined) throw new Error('eof');
    if (tok === '-') { pos += 1; return -factor(); }
    if (tok === '+') { pos += 1; return factor(); }
    if (tok === '(') { pos += 1; const v = expr(); if (tokens[pos++] !== ')') throw new Error('paren'); return v; }
    if (typeof tok === 'number') { pos += 1; return tok; }
    throw new Error('token');
  }
  try {
    const value = expr();
    if (pos !== tokens.length || !Number.isFinite(value) || Math.abs(value) > 1e15) return null;
    return Math.round(value * 1e6) / 1e6;
  } catch { return null; }
}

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
    pick(lang, `Hush Commander (${place}):`, `قائد أوامر Hush (${place}):`),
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
 * @param {function} [input.onRequestKey] /requestkey handler; returns a
 *   status code: 'requested' | 'already-unlocked' | 'not-encrypted' |
 *   'unavailable' (any other value is treated as 'unavailable')
 * @returns {{handled: boolean, text?: string, cleared?: boolean, notice?: string}}
 */
export function handleLocalCommand({
  text,
  scope = 'room',
  lang = 'en',
  selfName = 'Guest',
  localOnly = false,
  clear = null,
  notice = null,
  onRequestKey = null
} = {}) {
  const parsed = parseLocalCommand(text);
  if (!parsed) return { handled: false };
  const { name, argument } = parsed;
  const name_ = (name === 'commands' || name === 'commander') ? 'help' : name === 'emote' ? 'me' : name;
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
  if (name_ === 'joke') {
    const pool = pick(lang, JOKES, JOKES_AR);
    return { handled: true, text: pool[Math.floor(Math.random() * pool.length)] };
  }
  if (name_ === 'quote') {
    const pool = pick(lang, QUOTES, QUOTES_AR);
    return { handled: true, text: pool[Math.floor(Math.random() * pool.length)] };
  }
  if (name_ === 'calc') {
    const value = evaluateExpression(argument);
    if (value === null) {
      return show(pick(lang, 'Usage: /calc <expression> — e.g. /calc 2+3*4', 'الاستخدام: /calc <تعبير> — مثال: /calc 2+3*4'));
    }
    return { handled: true, text: `${clean(argument, 120)} = ${value}` };
  }
  if (name_ === 'afk') {
    const who = clean(selfName, 32) || 'Guest';
    const reason = clean(argument, 160);
    return { handled: true, text: pick(lang, `${who} is AFK${reason ? `: ${reason}` : '.'}`, `${who} غائب${reason ? `: ${reason}` : '.'}`) };
  }
  if (name_ === 'mood') {
    if (!argument) return show(pick(lang, 'Usage: /mood <how you feel>', 'الاستخدام: /mood <شعورك>'));
    const who = clean(selfName, 32) || 'Guest';
    return { handled: true, text: pick(lang, `${who} is feeling ${clean(argument, 120)}.`, `${who} يشعر بـ${clean(argument, 120)}`) };
  }
  if (name_ === 'now') {
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    return { handled: true, text: pick(lang, `Now (UTC): ${stamp}`, `الآن (UTC): ${stamp}`) };
  }
  if (name_ === 'requestkey' || name_ === 'keyrequest' || name_ === 'getkey') {
    // Runs before the localOnly gate on purpose: the requester is locked
    // out of encrypted chat precisely because they lack the key, and the
    // hand-off itself needs no chat command parsing (WebRTC only).
    let code = 'unavailable';
    try { code = typeof onRequestKey === 'function' ? onRequestKey() : 'unavailable'; }
    catch { code = 'unavailable'; }
    const messages = {
      requested: pick(lang, 'Key request sent. Waiting for the host to approve…', 'أُرسل طلب المفتاح. بانتظار موافقة المضيف…'),
      'already-unlocked': pick(lang, 'You already have the encryption key.', 'لديك مفتاح التشفير بالفعل.'),
      'not-encrypted': pick(lang, 'Encryption is not enabled here — no key needed.', 'التشفير غير مفعّل هنا — لا حاجة لأي مفتاح.'),
      unavailable: pick(lang, 'No host or key holder is available to share the key right now.', 'لا يوجد مضيف أو صاحب مفتاح متاح لمشاركة المفتاح الآن.')
    };
    return show(messages[code] || messages.unavailable);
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
  COMMAND_SUGGESTIONS,
  suggestCommands,
  suggestionSummary,
  parseLocalCommand,
  localCommandHelp,
  handleLocalCommand,
  evaluateExpression
};
