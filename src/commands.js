/**
 * Hush command engine (rooms + servers).
 *
 * One catalog, one parser, one executor. Realtime handlers run the same
 * functions, so `/help` can never disagree with the command that actually
 * exists, and both chat surfaces behave identically.
 *
 * Design rules:
 * - Pure: no I/O, no timers, no globals. The caller supplies context and
 *   performs side effects (persisting the reply, scheduling reminders).
 * - Bilingual by construction (English + Arabic) without touching the UI
 *   translation dictionaries, so new commands never break the i18n tests.
 * - Every input is clamped and stripped before it can reach a chat message.
 * - Destructive moderation stays out of chat commands on purpose; it lives in
 *   the audited admin buttons. Chat commands are safe, reversible actions.
 */

export const COMMAND_VERSION = '1.4.0';
// 2000 matches MAX_MESSAGE_LENGTH: the full catalog /help (42 commands,
// v15.19) no longer fits in 1800 and was truncated mid-line.
export const MAX_COMMAND_TEXT = 2000;
export const MAX_REMIND_MS = 24 * 60 * 60 * 1000;
export const MIN_REMIND_MS = 10_000;

const EIGHT_BALL = Object.freeze([
  'It is certain.', 'Without a doubt.', 'Yes, definitely.', 'Most likely.', 'Outlook good.',
  'Ask again later.', 'Cannot predict now.', 'Concentrate and ask again.', 'Do not count on it.',
  'My reply is no.', 'Outlook not so good.', 'Very doubtful.'
]);

const EIGHT_BALL_AR = Object.freeze([
  'أكيد.', 'بدون شك.', 'نعم بالتأكيد.', 'على الأرجح.', 'النتيجة جيدة.',
  'اسألني لاحقًا.', 'لا أستطيع التوقع الآن.', 'ركّز واسألني مرة أخرى.', 'لا تعتمد على ذلك.',
  'جوابي لا.', 'النتيجة غير جيدة.', 'مشكوك فيه جدًا.'
]);

const JOKES = Object.freeze([
  'Why did the scarecrow win an award? Because he was outstanding in his field.',
  'I told my computer I needed a break, and now it will not stop sending me Kit Kat ads.',
  'What do you call a fish without eyes? A fsh.',
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  'What did the ocean say to the beach? Nothing, it just waved.',
  'Why did the bicycle fall over? It was two-tired.',
  'What do you call cheese that is not yours? Nacho cheese.',
  'How does a penguin build its house? Igloos it together.'
]);

const JOKES_AR = Object.freeze([
  'لماذا ذهب الكمبيوتر إلى الطبيب؟ لأنه أصيب بفيروس!',
  'ما هو الشيء الذي له أسنان ولا يعض؟ المشط.',
  'ماذا يفعل النمر عندما يريد الاختباء؟ يرتدي ملابس مخططة... إنه مخطط بارع!',
  'ماذا قال القمر للأرض؟ أنت تنيرين حياتي.',
  'لماذا الخفاش دائمًا في عجلة؟ لأنه يطير!',
  'ما الذي يمشي ويقف في نفس الوقت؟ الساعة.',
  'لماذا أخذ الكتاب إلى المستشفى؟ لأنه كان «مجلدًا» وبحاجة لعملية!',
  'ما الفرق بين الصباح والمساء؟ الأول يأتي بالخير والثاني بالليل.'
]);

const QUOTES = Object.freeze([
  'The best way to predict the future is to create it. — Peter Drucker',
  'Simplicity is the soul of efficiency. — Austin Freeman',
  'Stay hungry, stay foolish. — Steve Jobs',
  'What we think, we become. — Buddha',
  'The only way to do great work is to love what you do. — Steve Jobs',
  'Small steps every day beat perfect plans someday.'
]);

const QUOTES_AR = Object.freeze([
  'أفضل طريقة للتنبؤ بالمستقبل هي صنعه. — بيتر دراكر',
  'البساطة هي روح الكفاءة. — أوستن فريمان',
  'ابقَ جائعًا للمعرفة، وابقَ أحمقًا بما يكفي لتجرّب. — ستيف جوبز',
  'ما نفكر فيه، نصبحه. — بوذا',
  'الطريقة الوحيدة للعمل العظيم هي أن تحب ما تفعله. — ستيف جوبز',
  'خطوات صغيرة كل يوم خير من خطط مثالية لا تأتي أبدًا.'
]);

/** Normalize Arabic-Indic digits and × ÷ symbols, then tokenize. */
function tokenizeCalc(input) {
  const normalized = String(input)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/×|x/gi, '*')
    .replace(/÷/g, '/')
    .replace(/,/g, '.');
  const tokens = [];
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === ' ') { i += 1; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let seenDot = false;
      while (j < normalized.length && /[0-9.]/.test(normalized[j])) {
        if (normalized[j] === '.') { if (seenDot) return null; seenDot = true; }
        j += 1;
      }
      const value = Number(normalized.slice(i, j));
      if (!Number.isFinite(value)) return null;
      tokens.push({ type: 'num', value });
      i = j;
      continue;
    }
    if ('+-*/%()'.includes(ch)) { tokens.push({ type: ch }); i += 1; continue; }
    return null;
  }
  return tokens;
}

/**
 * Evaluate a basic arithmetic expression (+ - * / % parentheses, unary
 * minus) without eval. Returns a rounded number or null when invalid,
 * dividing by zero, or out of a sane magnitude.
 */
export function evaluateExpression(input) {
  const raw = String(input ?? '').trim();
  if (!raw || raw.length > 120) return null;
  const tokens = tokenizeCalc(raw);
  if (!tokens || !tokens.length) return null;
  let pos = 0;
  const peek = () => tokens[pos];
  function parseExpr() {
    let value = parseTerm();
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = tokens[pos++].type;
      const rhs = parseTerm();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  }
  function parseTerm() {
    let value = parseFactor();
    while (peek() && (peek().type === '*' || peek().type === '/' || peek().type === '%')) {
      const op = tokens[pos++].type;
      const rhs = parseFactor();
      if ((op === '/' || op === '%') && rhs === 0) throw new Error('div0');
      value = op === '*' ? value * rhs : op === '/' ? value / rhs : value % rhs;
    }
    return value;
  }
  function parseFactor() {
    const token = peek();
    if (!token) throw new Error('eof');
    if (token.type === '-') { pos += 1; return -parseFactor(); }
    if (token.type === '+') { pos += 1; return parseFactor(); }
    if (token.type === '(') {
      pos += 1;
      const value = parseExpr();
      if (!peek() || peek().type !== ')') throw new Error('paren');
      pos += 1;
      return value;
    }
    if (token.type === 'num') { pos += 1; return token.value; }
    throw new Error('token');
  }
  try {
    const value = parseExpr();
    if (pos !== tokens.length || !Number.isFinite(value) || Math.abs(value) > 1e15) return null;
    return Math.round(value * 1e6) / 1e6;
  } catch {
    return null;
  }
}

const CATALOG = Object.freeze([
  {
    name: 'help', aliases: ['commands', 'commander'], scope: ['room', 'server'],
    usage: '/help [command]',
    summaryEn: 'Show every command (or details for one).',
    summaryAr: 'اعرض كل الأوامر أو تفاصيل أمر واحد.'
  },
  {
    name: 'play', aliases: [], scope: ['room', 'server'],
    usage: '/play <url> (or reply to a file with /play)',
    summaryEn: 'Play a YouTube link or media file for everyone — as the camera, with its sound.',
    summaryAr: 'شغّل رابط يوتيوب أو ملف وسائط للجميع — ككاميرا مع الصوت.'
  },
  {
    name: 'me', aliases: ['emote'], scope: ['room', 'server'],
    usage: '/me <action>',
    summaryEn: 'Send an action in the third person.',
    summaryAr: 'أرسل فعلًا بصيغة الغائب.'
  },
  {
    name: 'shrug', aliases: [], scope: ['room', 'server'],
    usage: '/shrug [text]',
    summaryEn: 'Append the classic shrug.',
    summaryAr: 'أضف تعبير اللامبالاة الشهير.'
  },
  {
    name: 'roll', aliases: ['dice'], scope: ['room', 'server'],
    usage: '/roll [2d6]',
    summaryEn: 'Roll dice (1-20 dice, 2-1000 sides).',
    summaryAr: 'ارمِ النرد (1-20 نرد، 2-1000 وجه).'
  },
  {
    name: 'flip', aliases: ['coin'], scope: ['room', 'server'],
    usage: '/flip',
    summaryEn: 'Flip a coin.',
    summaryAr: 'اقلب عملة.'
  },
  {
    name: '8ball', aliases: ['eightball'], scope: ['room', 'server'],
    usage: '/8ball <question>',
    summaryEn: 'Ask the magic 8-ball.',
    summaryAr: 'اسأل الكرة السحرية.'
  },
  {
    name: 'time', aliases: ['date'], scope: ['room', 'server'],
    usage: '/time',
    summaryEn: 'Show the server time in UTC.',
    summaryAr: 'اعرض وقت الخادم بتوقيت UTC.'
  },
  {
    name: 'ping', aliases: ['pong'], scope: ['room', 'server'],
    usage: '/ping',
    summaryEn: 'Check that the realtime link is alive.',
    summaryAr: 'تحقق من أن اتصال الوقت الحقيقي يعمل.'
  },
  {
    name: 'stats', aliases: ['serverinfo', 'roominfo'], scope: ['room', 'server'],
    usage: '/stats',
    summaryEn: 'Show room/server statistics.',
    summaryAr: 'اعرض إحصاءات الغرفة/السيرفر.'
  },
  {
    name: 'who', aliases: ['online', 'users'], scope: ['room', 'server'],
    usage: '/who',
    summaryEn: 'List the people here right now.',
    summaryAr: 'اعرض الموجودين الآن.'
  },
  {
    name: 'whois', aliases: ['find'], scope: ['room', 'server'],
    usage: '/whois <name>',
    summaryEn: 'Find a person by display name.',
    summaryAr: 'ابحث عن شخص باسمه.'
  },
  {
    name: 'guard', aliases: ['protection'], scope: ['room', 'server'],
    usage: '/guard',
    summaryEn: 'Show Hush Guard protection status.',
    summaryAr: 'اعرض حالة حماية Hush Guard.'
  },
  {
    name: 'audit', aliases: ['logs'], scope: ['room', 'server'], privileged: true,
    usage: '/audit [count]',
    summaryEn: 'Show the latest audit events (host/moderator only).',
    summaryAr: 'اعرض آخر أحداث السجل (للمضيف/المشرف فقط).'
  },
  {
    name: 'invite', aliases: ['link'], scope: ['room', 'server'],
    usage: '/invite',
    summaryEn: 'Show the invite link/code for this room or server.',
    summaryAr: 'اعرض رابط/رمز دعوة هذه الغرفة أو السيرفر.'
  },
  {
    name: 'poll', aliases: ['vote'], scope: ['room', 'server'],
    usage: '/poll <question> | option 1 | option 2',
    summaryEn: 'Post a numbered poll (2-6 options).',
    summaryAr: 'انشر استطلاعًا مرقّمًا (2-6 خيارات).'
  },
  {
    name: 'remind', aliases: ['reminder'], scope: ['room', 'server'],
    usage: '/remind <10m|2h|1d> <text>',
    summaryEn: 'Ask Hush Guard to remind everyone later (max 24h).',
    summaryAr: 'اطلب من Hush Guard تذكير الجميع لاحقًا (حد أقصى 24 ساعة).'
  },
  {
    name: 'clear', aliases: ['cls'], scope: ['room', 'server'],
    usage: '/clear',
    summaryEn: 'Clear your own local chat view (nothing is deleted for others).',
    summaryAr: 'امسح عرض المحادثة لديك فقط (لا يُحذف شيء للآخرين).'
  },
  {
    name: 'version', aliases: ['about'], scope: ['room', 'server'],
    usage: '/version',
    summaryEn: 'Show the Hush version.',
    summaryAr: 'اعرض إصدار Hush.'
  },
  {
    name: 'joke', aliases: ['funny'], scope: ['room', 'server'],
    usage: '/joke',
    summaryEn: 'Tell a random joke.',
    summaryAr: 'احكِ نكتة عشوائية.'
  },
  {
    name: 'quote', aliases: [], scope: ['room', 'server'],
    usage: '/quote',
    summaryEn: 'Share a random quote.',
    summaryAr: 'شارك اقتباسًا عشوائيًا.'
  },
  {
    name: 'calc', aliases: ['math'], scope: ['room', 'server'],
    usage: '/calc <2+3*4>',
    summaryEn: 'Calculate an expression ( + - * / % and parentheses ).',
    summaryAr: 'احسب تعبيرًا (+ - * / % وأقواس).'
  },
  {
    name: 'afk', aliases: ['away'], scope: ['room', 'server'],
    usage: '/afk [reason]',
    summaryEn: 'Tell everyone you are away.',
    summaryAr: 'أخبر الجميع أنك غائب.'
  },
  {
    name: 'mood', aliases: ['feeling'], scope: ['room', 'server'],
    usage: '/mood <how you feel>',
    summaryEn: 'Share how you feel.',
    summaryAr: 'شارك شعورك.'
  },
  {
    name: 'now', aliases: ['datetime'], scope: ['room', 'server'],
    usage: '/now',
    summaryEn: 'Show the current date and time (UTC).',
    summaryAr: 'اعرض التاريخ والوقت الحالي (UTC).'
  },
  {
    name: 'mic', aliases: ['mute'], scope: ['room', 'server'],
    usage: '/mic',
    summaryEn: 'Toggle your microphone.',
    summaryAr: 'شغّل/أوقف الميكروفون لديك.'
  },
  {
    name: 'cam', aliases: ['camera', 'video'], scope: ['room', 'server'],
    usage: '/cam',
    summaryEn: 'Toggle your camera.',
    summaryAr: 'شغّل/أوقف الكاميرا لديك.'
  },
  {
    name: 'screen', aliases: ['share'], scope: ['room', 'server'],
    usage: '/screen',
    summaryEn: 'Start or stop sharing your screen.',
    summaryAr: 'ابدأ/أوقف مشاركة شاشتك.'
  },
  {
    name: 'hand', aliases: ['raise'], scope: ['room', 'server'],
    usage: '/hand',
    summaryEn: 'Raise or lower your hand.',
    summaryAr: 'ارفع/أنزل يدك.'
  },
  {
    name: 'deafen', aliases: ['deaf'], scope: ['room', 'server'],
    usage: '/deafen',
    summaryEn: 'Deafen (mute everyone for you) or undeafen.',
    summaryAr: 'اكتم صوت الجميع لديك أو أعد تشغيله.'
  },
  {
    name: 'focus', aliases: [], scope: ['room', 'server'],
    usage: '/focus',
    summaryEn: 'Toggle focus mode (bigger stage, less chrome).',
    summaryAr: 'فعّل/عطّل وضع التركيز (شاشة أكبر).'
  },
  {
    name: 'night', aliases: ['dark'], scope: ['room', 'server'],
    usage: '/night',
    summaryEn: 'Switch to the dark theme.',
    summaryAr: 'بدّل إلى السمة الداكنة.'
  },
  {
    name: 'day', aliases: ['light'], scope: ['room', 'server'],
    usage: '/day',
    summaryEn: 'Switch to the light theme.',
    summaryAr: 'بدّل إلى السمة الفاتحة.'
  },
  {
    name: 'large', aliases: ['bigtext'], scope: ['room', 'server'],
    usage: '/large',
    summaryEn: 'Use large text.',
    summaryAr: 'استخدم خطًا كبيرًا.'
  },
  {
    name: 'small', aliases: [], scope: ['room', 'server'],
    usage: '/small',
    summaryEn: 'Use small text.',
    summaryAr: 'استخدم خطًا صغيرًا.'
  },
  {
    name: 'lang', aliases: ['language'], scope: ['room', 'server'],
    usage: '/lang [ar|en]',
    summaryEn: 'Switch the interface language (ar/en, or toggle).',
    summaryAr: 'بدّل لغة الواجهة (ar/en أو تبديل).'
  },
  {
    name: 'pin', aliases: [], scope: ['room'],
    usage: '/pin (reply to a message first)',
    summaryEn: 'Pin the replied-to message (host).',
    summaryAr: 'ثبّت الرسالة المُرَدّ عليها (للمضيف).'
  },
  {
    name: 'unpin', aliases: [], scope: ['room'],
    usage: '/unpin',
    summaryEn: 'Remove the pinned message.',
    summaryAr: 'أزل الرسالة المثبتة.'
  },
  {
    name: 'search', aliases: ['grep'], scope: ['room', 'server'],
    usage: '/search <text>',
    summaryEn: 'Search the chat for text.',
    summaryAr: 'ابحث في المحادثة عن نص.'
  },
  {
    name: 'copy', aliases: ['clip'], scope: ['room', 'server'],
    usage: '/copy (reply to a message, or copies the last one)',
    summaryEn: 'Copy a message to your clipboard.',
    summaryAr: 'انسخ رسالة إلى الحافظة.'
  },
  {
    name: 'export', aliases: ['download'], scope: ['room', 'server'],
    usage: '/export',
    summaryEn: 'Download this chat as a text file.',
    summaryAr: 'نزّل هذه المحادثة كملف نصي.'
  },
  {
    name: 'requestkey', aliases: ['keyrequest', 'getkey'], scope: ['room', 'server'],
    usage: '/requestkey',
    summaryEn: 'Ask the host or a key holder to share the encryption key over a secure WebRTC channel.',
    summaryAr: 'اطلب من المضيف أو صاحب المفتاح مشاركة مفتاح التشفير عبر قناة WebRTC آمنة.'
  }
]);

export const COMMANDS = CATALOG;

export function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const match = trimmed.match(/^\/([a-z0-9]+)(?:\s+([\s\S]*))?$/i);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    argument: (match[2] || '').trim(),
    raw: trimmed
  };
}

export function findCommand(name) {
  const needle = String(name ?? '').toLowerCase();
  return CATALOG.find((command) => command.name === needle || command.aliases.includes(needle)) ?? null;
}

export function commandsForScope(scope) {
  const wanted = scope === 'server' ? 'server' : 'room';
  return CATALOG.filter((command) => command.scope.includes(wanted));
}

function pick(lang, en, ar) {
  return String(lang).toLowerCase().startsWith('ar') ? ar : en;
}

function cleanInline(value, max = 200) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function cleanPlayUrl(value) {
  const raw = String(value ?? '').trim().slice(0, 2048);
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password) return '';
  if (!url.hostname || url.hostname.includes('..')) return '';
  return url.toString();
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be'
]);

/** Extract a YouTube video id from watch/shorts/live/youtu.be links. */
export function parseYouTubeId(value) {
  const cleaned = cleanPlayUrl(value);
  if (!cleaned) return '';
  let url;
  try { url = new URL(cleaned); } catch { return ''; }
  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) return '';
  const candidate = host === 'youtu.be'
    ? url.pathname.split('/').filter(Boolean)[0]
    : (url.searchParams.get('v')
      || url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,})/)?.[1]
      || '');
  return /^[\w-]{6,20}$/.test(candidate || '') ? candidate : '';
}

const PLAY_VIDEO_EXT = /\.(?:mp4|m4v|mov|webm|ogv|mkv)$/i;
const PLAY_AUDIO_EXT = /\.(?:mp3|wav|ogg|oga|opus|m4a|flac)$/i;
const PLAY_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;

/**
 * Classify a playable URL (or attachment name/mime) as video/audio/image.
 * YouTube is detected first because it is watched through a synchronized
 * iframe — browsers can never capture it as a WebRTC track (CORS/DRM).
 */
export function classifyPlayUrl(value, mime = '') {
  const raw = String(value ?? '');
  if (parseYouTubeId(raw)) return 'youtube';
  const type = String(mime || '').toLowerCase();
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('image/')) return 'image';
  let pathname = raw;
  try { pathname = new URL(raw).pathname; } catch { pathname = raw.split(/[?#]/)[0]; }
  if (PLAY_VIDEO_EXT.test(pathname)) return 'video';
  if (PLAY_AUDIO_EXT.test(pathname)) return 'audio';
  if (PLAY_IMAGE_EXT.test(pathname)) return 'image';
  return 'file';
}

/**
 * Validate a replied-to attachment proposed as a /play source. Accepts the
 * same-origin upload paths assignments already validated (`/uploads/...`)
 * plus absolute http(s) media URLs; returns a clamped plain object or null.
 * Playable kinds only: video, image (incl. GIF) and audio.
 */
export function cleanPlayAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = String(raw.url ?? '').trim().slice(0, 2048);
  if (!url || url.includes('..') || url.includes('\\')) return null;
  const isUpload = url.startsWith('/uploads/');
  const httpUrl = isUpload ? '' : cleanPlayUrl(url);
  if (!isUpload && !httpUrl) return null;
  const name = cleanInline(raw.name || 'media', 120) || 'media';
  const mime = String(raw.mime || '').slice(0, 100);
  const kind = classifyPlayUrl(isUpload ? name : url, mime);
  if (!['video', 'audio', 'image'].includes(kind)) return null;
  return {
    url: isUpload ? url : httpUrl,
    name,
    mime,
    kind,
    size: Number.isFinite(Number(raw.size)) ? Math.max(0, Number(raw.size)) : 0
  };
}

function formatHelp(scope, lang, focus) {
  const commands = commandsForScope(scope);
  const target = focus ? findCommand(focus) : null;
  if (focus && !target) {
    return pick(lang,
      `No command named "/${cleanInline(focus, 24)}". Use /help for the full list.`,
      `لا يوجد أمر باسم "/${cleanInline(focus, 24)}". استخدم /help للقائمة الكاملة.`
    );
  }
  if (target) {
    const summary = pick(lang, target.summaryEn, target.summaryAr);
    const scopeLabel = target.scope.length > 1
      ? pick(lang, 'rooms + servers', 'الغرف + السيرفرات')
      : pick(lang, target.scope[0], target.scope[0] === 'room' ? 'الغرف' : 'السيرفرات');
    return [
      `Hush Guard — /${target.name}`,
      `${pick(lang, 'Usage', 'الاستخدام')}: ${target.usage}`,
      `${pick(lang, 'What it does', 'الوظيفة')}: ${summary}`,
      `${pick(lang, 'Available in', 'متاح في')}: ${scopeLabel}`
    ].join('\n');
  }
  const lines = commands.map((command) => {
    const summary = pick(lang, command.summaryEn, command.summaryAr);
    const tag = command.privileged ? pick(lang, ' (staff)', ' (للمشرفين)') : '';
    return `/${command.name}${tag} — ${summary}`;
  });
  return [
    pick(lang, 'Hush Guard commands (rooms + servers):', 'أوامر Hush Guard (الغرف + السيرفرات):'),
    ...lines,
    pick(lang, 'Tip: /help <command> shows usage.', 'تلميح: /help <أمر> يعرض طريقة الاستخدام.')
  ].join('\n');
}

function formatPeople(people, lang) {
  if (!Array.isArray(people) || !people.length) {
    return pick(lang, 'Nobody is listed right now.', 'لا يوجد أحد حاليًا.');
  }
  return people.slice(0, 60).map((person) => cleanInline(person?.name || person, 32)).filter(Boolean).join(', ');
}

function parseDice(argument) {
  const match = String(argument || '').trim().match(/^(\d{0,2})\s*d\s*(\d{1,4})$/i);
  const count = Math.min(20, Math.max(1, Number(match?.[1] || 1)));
  const sides = Math.min(1000, Math.max(2, Number(match?.[2] || 6)));
  return { count, sides };
}

function parseDuration(value) {
  const match = String(value || '').trim().match(/^(\d{1,4})\s*(s|m|h|d)$/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  // v15.24 review: enforce MIN_REMIND_MS — `/remind 0s` (or 1s) fired
  // instantly, and MIN_REMIND_MS was defined but never applied.
  const ms = amount * multiplier;
  return Math.min(MAX_REMIND_MS, Math.max(ms > 0 ? MIN_REMIND_MS : 0, ms));
}

function result(name, text, extra = {}) {
  return { ok: true, name, text: String(text).slice(0, MAX_COMMAND_TEXT), ...extra };
}

function failure(name, error, text, extra = {}) {
  return { ok: false, name, error, text: String(text).slice(0, MAX_COMMAND_TEXT), ...extra };
}

/**
 * Execute a chat command.
 *
 * @param {object} input
 * @param {string} input.text       raw composer text (must start with "/")
 * @param {'room'|'server'} input.scope
 * @param {'en'|'ar'|string} input.lang
 * @param {string} input.selfName   display name of the sender
 * @param {boolean} input.isStaff   host / moderator (enables /audit)
 * @param {object} input.context    stats, people, guard, invite, audit, version
 * @param {function} [input.random] injectable RNG for tests
 */
export function executeCommand({
  text,
  scope = 'room',
  lang = 'en',
  selfName = 'Guest',
  isStaff = false,
  context = {},
  random = Math.random
} = {}) {
  const parsed = parseCommand(text);
  if (!parsed) return null;
  const command = findCommand(parsed.name);
  if (!command) {
    return failure(parsed.name, 'unknown', pick(lang,
      `Unknown command: /${cleanInline(parsed.name, 24)}. Use /help.`,
      `أمر غير معروف: /${cleanInline(parsed.name, 24)}. استخدم /help.`
    ));
  }
  if (!command.scope.includes(scope === 'server' ? 'server' : 'room')) {
    return failure(command.name, 'wrong-scope', pick(lang,
      `/${command.name} is not available here.`,
      `/${command.name} غير متاح هنا.`
    ));
  }
  const argument = parsed.argument;

  switch (command.name) {
    case 'help': {
      const focus = argument ? argument.split(/\s+/)[0] : '';
      if (focus && !findCommand(focus)) {
        return failure('help', 'unknown', pick(lang,
          `No command named "/${cleanInline(focus, 24)}". Use /help for the full list.`,
          `لا يوجد أمر باسم "/${cleanInline(focus, 24)}". استخدم /help للقائمة الكاملة.`
        ));
      }
      return result('help', formatHelp(scope, lang, focus));
    }
    case 'play': {
      const url = cleanPlayUrl(argument);
      // `/play` with no URL plays the attachment of the replied-to message
      // (realtime resolves it into context.playAttachment before executing).
      const attachment = !url ? cleanPlayAttachment(context.playAttachment) : null;
      if (!url && !attachment) {
        return failure('play', 'usage', pick(lang,
          'Usage: /play <YouTube or http(s) media url> — or reply to a video/image/GIF/audio file with /play',
          'الاستخدام: /play <رابط يوتيوب أو وسائط http(s)> — أو رد على ملف فيديو/صورة/GIF/صوت بـ/play'
        ));
      }
      if (attachment) {
        return result('play', pick(lang,
          `Hush Guard is playing: ${attachment.name}`,
          `Hush Guard يشغّل: ${attachment.name}`
        ), {
          playUrl: attachment.url,
          play: {
            source: 'attachment',
            kind: attachment.kind,
            url: attachment.url,
            name: attachment.name,
            mime: attachment.mime
          }
        });
      }
      const youtubeId = parseYouTubeId(url);
      const kind = youtubeId ? 'youtube' : classifyPlayUrl(url);
      return result('play', pick(lang,
        `Hush Guard is playing: ${url}`,
        `Hush Guard يشغّل: ${url}`
      ), {
        playUrl: url,
        play: {
          source: youtubeId ? 'youtube' : 'url',
          kind,
          url,
          ...(youtubeId ? { youtubeId } : {})
        }
      });
    }
    case 'me': {
      if (!argument) {
        return failure('me', 'usage', pick(lang,
          `Usage: /${command.name} <action>`,
          `الاستخدام: /${command.name} <فعل>`
        ));
      }
      return result('me', `${cleanInline(selfName, 32) || 'Guest'} ${cleanInline(argument, 280)}`);
    }
    case 'shrug':
      return result('shrug', [cleanInline(argument, 260), '¯\\_(ツ)_/¯'].filter(Boolean).join(' '));
    case 'roll': {
      const { count, sides } = parseDice(argument);
      const rolls = Array.from({ length: count }, () => 1 + Math.floor(random() * sides));
      const total = rolls.reduce((sum, value) => sum + value, 0);
      return result('roll', pick(lang,
        `${count}d${sides}: ${rolls.join(' + ')} = ${total}`,
        `${count}d${sides}: ${rolls.join(' + ')} = ${total}`
      ), { commandFx: { name: 'roll', count, sides, rolls, total } });
    }
    case 'flip': {
      const heads = random() < 0.5;
      return result('flip', pick(lang,
        `Coin: ${heads ? 'Heads' : 'Tails'}`,
        `العملة: ${heads ? 'وجه' : 'ظهر'}`
      ), { commandFx: { name: 'flip', result: heads ? 'heads' : 'tails' } });
    }
    case '8ball': {
      if (!argument) {
        return failure('8ball', 'usage', pick(lang,
          'Usage: /8ball <question>',
          'الاستخدام: /8ball <سؤال>'
        ));
      }
      const pool = String(lang).toLowerCase().startsWith('ar') ? EIGHT_BALL_AR : EIGHT_BALL;
      const answer = pool[Math.floor(random() * pool.length)] || pool[0];
      return result('8ball', pick(lang,
        `Question: ${cleanInline(argument, 240)}\nAnswer: ${answer}`,
        `السؤال: ${cleanInline(argument, 240)}\nالجواب: ${answer}`
      ), { commandFx: { name: '8ball', question: cleanInline(argument, 240), answer } });
    }
    case 'time':
      return result('time', pick(lang,
        `Server time: ${new Date().toISOString()} (UTC)`,
        `وقت الخادم: ${new Date().toISOString()} (UTC)`
      ));
    case 'ping':
      return result('ping', pick(lang,
        `Pong. Server clock: ${Date.now()}. If the badge is high, try a wired network or a closer TURN relay.`,
        `بونغ. ساعة الخادم: ${Date.now()}. إن كان البنق مرتفعًا، جرّب شبكة سلكية أو خادم TURN أقرب.`
      ));
    case 'stats': {
      const stats = context.stats || {};
      const lines = [
        pick(lang, 'Hush statistics:', 'إحصاءات Hush:'),
        `${pick(lang, 'Place', 'المكان')}: ${cleanInline(stats.name || (scope === 'server' ? 'Server' : 'Room'), 48)}`,
        `${pick(lang, 'People now', 'الموجودون الآن')}: ${Number(stats.people) || 0}`,
        `${pick(lang, 'Messages', 'الرسائل')}: ${Number(stats.messages) || 0}`
      ];
      if (Number.isFinite(stats.channels)) lines.push(`${pick(lang, 'Channels', 'القنوات')}: ${Number(stats.channels)}`);
      if (Number.isFinite(stats.createdAt) && stats.createdAt > 0) {
        lines.push(`${pick(lang, 'Created', 'أُنشئ')}: ${new Date(stats.createdAt).toISOString()}`);
      }
      return result('stats', lines.join('\n'));
    }
    case 'who': {
      const people = Array.isArray(context.people) ? context.people : [];
      return result('who', `${pick(lang, 'Here now', 'الموجودون الآن')} (${people.length}): ${formatPeople(people, lang)}`);
    }
    case 'whois': {
      if (!argument) {
        return failure('whois', 'usage', pick(lang,
          'Usage: /whois <name>',
          'الاستخدام: /whois <اسم>'
        ));
      }
      const needle = cleanInline(argument, 32).toLowerCase();
      const people = Array.isArray(context.people) ? context.people : [];
      const matches = people.filter((person) => cleanInline(person?.name || person, 32).toLowerCase().includes(needle));
      if (!matches.length) {
        return failure('whois', 'not-found', pick(lang,
          `No person matching "${cleanInline(argument, 32)}".`,
          `لا يوجد شخص مطابق لـ "${cleanInline(argument, 32)}".`
        ));
      }
      const lines = matches.slice(0, 8).map((person) => {
        const name = cleanInline(person?.name || person, 32);
        const extra = [];
        if (person?.isHost) extra.push(pick(lang, 'host', 'مضيف'));
        if (person?.isGuard) extra.push(pick(lang, 'protection', 'حماية'));
        if (person?.micOn) extra.push('mic on');
        return `${name}${extra.length ? ` — ${extra.join(', ')}` : ''}`;
      });
      return result('whois', `${pick(lang, 'Matches', 'النتائج')} (${matches.length}):\n${lines.join('\n')}`);
    }
    case 'guard': {
      const guard = context.guard || {};
      return result('guard', [
        'Hush Guard',
        `${pick(lang, 'Mode', 'الوضع')}: ${cleanInline(guard.mode || 'off', 20)}`,
        `${pick(lang, 'Scanned uploads', 'الملفات المفحوصة')}: ${Number(guard.scanned) || 0}`,
        `${pick(lang, 'Blocked', 'المحجوبة')}: ${Number(guard.blocked) || 0}`,
        pick(lang,
          'Every upload is validated twice: browser preflight, then server antivirus/magic-byte checks.',
          'كل رفع يُفحص مرتين: فحص مسبق في المتصفح ثم فحص فيروس/بصمة ملف على الخادم.'
        )
      ].join('\n'));
    }
    case 'audit': {
      if (!isStaff) {
        return failure('audit', 'forbidden', pick(lang,
          'Only the host/moderator can read the audit log.',
          'المضيف/المشرف فقط يمكنه قراءة سجل التدقيق.'
        ));
      }
      const limit = Math.min(30, Math.max(1, Number.parseInt(argument, 10) || 10));
      const entries = Array.isArray(context.audit) ? context.audit.slice(0, limit) : [];
      if (!entries.length) return result('audit', pick(lang, 'Audit log is empty.', 'سجل التدقيق فارغ.'));
      const lines = entries.map((entry) => {
        const when = new Date(Number(entry.at) || Date.now()).toISOString().slice(11, 19);
        return `${when} ${cleanInline(entry.type || 'event', 40)} — ${cleanInline(entry.actor || 'system', 24)}${entry.detail ? `: ${cleanInline(entry.detail, 120)}` : ''}`;
      });
      return result('audit', `${pick(lang, 'Recent audit events', 'أحدث أحداث السجل')} (${entries.length}):\n${lines.join('\n')}`);
    }
    case 'invite': {
      const invite = context.invite || {};
      if (scope === 'server') {
        const link = cleanInline(invite.link || '', 300);
        const code = cleanInline(invite.code || '', 24);
        if (!link && !code) return failure('invite', 'unavailable', pick(lang, 'No invite is available.', 'لا توجد دعوة متاحة.'));
        return result('invite', [`${pick(lang, 'Invite link', 'رابط الدعوة')}: ${link || '—'}`, `${pick(lang, 'Invite code', 'رمز الدعوة')}: ${code || '—'}`].join('\n'));
      }
      return result('invite', `${pick(lang, 'Room code', 'رمز الغرفة')}: ${cleanInline(invite.code || '', 24) || '—'}`);
    }
    case 'poll': {
      const parts = argument.split('|').map((part) => cleanInline(part, 120)).filter(Boolean);
      if (parts.length < 3) {
        return failure('poll', 'usage', pick(lang,
          'Usage: /poll <question> | option 1 | option 2',
          'الاستخدام: /poll <سؤال> | خيار 1 | خيار 2'
        ));
      }
      const [question, ...options] = parts.slice(0, 7);
      return result('poll', [
        `${pick(lang, 'Poll', 'استطلاع')}: ${question}`,
        ...options.map((option, index) => `${index + 1}. ${option}`),
        pick(lang, 'Reply with the option number.', 'أجب برقم الخيار.')
      ].join('\n'));
    }
    case 'remind': {
      const match = argument.match(/^(\d{1,4}\s*[smhd])\s+([\s\S]+)$/i);
      const delay = match ? parseDuration(match[1]) : 0;
      if (!delay || !match[2].trim()) {
        return failure('remind', 'usage', pick(lang,
          'Usage: /remind <10m|2h|1d> <text>',
          'الاستخدام: /remind <10د|2س|1ي> <النص>'
        ));
      }
      const remindText = cleanInline(match[2], 300);
      const minutes = Math.max(1, Math.round(delay / 60_000));
      return result('remind', pick(lang,
        `Reminder set for ${minutes} minute(s): ${remindText}`,
        `تم ضبط تذكير بعد ${minutes} دقيقة: ${remindText}`
      ), { action: 'remind', remindAt: Date.now() + delay, remindText, remindBy: cleanInline(selfName, 32) });
    }
    case 'clear':
      return result('clear', pick(lang,
        'Chat view cleared for you. Other people still see the history.',
        'تم مسح عرض المحادثة لديك. الآخرون ما زالوا يرون السجل.'
      ), { action: 'clear' });
    case 'version': {
      const version = cleanInline(context.version || '', 32) || 'unknown';
      return result('version', `Hush v${version} — commands v${COMMAND_VERSION}, PING OP v${cleanInline(context.pingVersion || '1.6.0', 16)}`);
    }
    case 'joke': {
      const pool = String(lang).toLowerCase().startsWith('ar') ? JOKES_AR : JOKES;
      return result('joke', pool[Math.floor(random() * pool.length)] || pool[0]);
    }
    case 'quote': {
      const pool = String(lang).toLowerCase().startsWith('ar') ? QUOTES_AR : QUOTES;
      return result('quote', pool[Math.floor(random() * pool.length)] || pool[0]);
    }
    case 'calc': {
      const value = evaluateExpression(argument);
      if (value === null) {
        return failure('calc', 'usage', pick(lang,
          'Usage: /calc <expression> — e.g. /calc 2+3*4 or /calc (10-2)/4',
          'الاستخدام: /calc <تعبير> — مثال: /calc 2+3*4 أو /calc (10-2)/4'
        ));
      }
      return result('calc', pick(lang,
        `${cleanInline(argument, 120)} = ${value}`,
        `${cleanInline(argument, 120)} = ${value}`
      ));
    }
    case 'afk': {
      const who = cleanInline(selfName, 32) || 'Guest';
      const reason = cleanInline(argument, 160);
      return result('afk', pick(lang,
        `${who} is AFK${reason ? `: ${reason}` : '.'}`,
        `${who} غائب${reason ? `: ${reason}` : '.'}`
      ));
    }
    case 'mood': {
      if (!argument) {
        return failure('mood', 'usage', pick(lang,
          'Usage: /mood <how you feel> — e.g. /mood happy',
          'الاستخدام: /mood <شعورك> — مثال: /mood سعيد'
        ));
      }
      const who = cleanInline(selfName, 32) || 'Guest';
      return result('mood', pick(lang,
        `${who} is feeling ${cleanInline(argument, 120)}.`,
        `${who} يشعر بـ${cleanInline(argument, 120)}.`
      ));
    }
    case 'now':
      return result('now', pick(lang,
        `Now (UTC): ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
        `الآن (UTC): ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`
      ));
    case 'mic':
    case 'cam':
    case 'screen':
    case 'hand':
    case 'deafen':
    case 'focus': {
      const labels = {
        mic: ['Microphone toggled.', 'تم تبديل الميكروفون.'],
        cam: ['Camera toggled.', 'تم تبديل الكاميرا.'],
        screen: ['Screen sharing toggled.', 'تم تبديل مشاركة الشاشة.'],
        hand: ['Hand toggled.', 'تم تبديل رفع اليد.'],
        deafen: ['Deafen toggled.', 'تم تبديل كتم السماعات.'],
        focus: ['Focus mode toggled.', 'تم تبديل وضع التركيز.']
      };
      const [en, ar] = labels[command.name];
      return result(command.name, pick(lang, en, ar), {
        action: command.name,
        clientAction: { name: command.name }
      });
    }
    case 'night':
      return result('night', pick(lang, 'Dark theme on.', 'السمة الداكنة مفعّلة.'), {
        action: 'theme',
        clientAction: { name: 'theme', value: 'dark' }
      });
    case 'day':
      return result('day', pick(lang, 'Light theme on.', 'السمة الفاتحة مفعّلة.'), {
        action: 'theme',
        clientAction: { name: 'theme', value: 'light' }
      });
    case 'large':
      return result('large', pick(lang, 'Large text on.', 'الخط الكبير مفعّل.'), {
        action: 'fontsize',
        clientAction: { name: 'fontsize', value: 'large' }
      });
    case 'small':
      return result('small', pick(lang, 'Small text on.', 'الخط الصغير مفعّل.'), {
        action: 'fontsize',
        clientAction: { name: 'fontsize', value: 'small' }
      });
    case 'lang': {
      const wanted = cleanInline(argument, 24).toLowerCase();
      const value = wanted.startsWith('ar') || wanted.includes('عرب')
        ? 'ar'
        : (wanted.startsWith('en') || wanted.includes('eng') ? 'en' : 'toggle');
      return result('lang', pick(lang, 'Interface language updated.', 'تم تحديث لغة الواجهة.'), {
        action: 'lang',
        clientAction: { name: 'lang', value }
      });
    }
    case 'pin': {
      // Message ids are server-generated tokens; keep only id-safe characters
      // so a crafted value can never inject markup into clients.
      const messageId = cleanInline(context.replyMessageId || '', 64).replace(/[^A-Za-z0-9_-]/g, '');
      if (!messageId) {
        return failure('pin', 'usage', pick(lang,
          'Reply to a message first, then use /pin.',
          'رد على رسالة أولًا ثم استخدم /pin.'
        ));
      }
      return result('pin', pick(lang, 'Message pinned.', 'تم تثبيت الرسالة.'), {
        action: 'pin',
        clientAction: { name: 'pin', messageId }
      });
    }
    case 'unpin':
      return result('unpin', pick(lang, 'Pinned message removed.', 'أُزيلت الرسالة المثبتة.'), {
        action: 'unpin',
        clientAction: { name: 'unpin' }
      });
    case 'search':
      return result('search', pick(lang,
        argument ? `Searching for "${cleanInline(argument, 120)}".` : 'Chat search opened.',
        argument ? `جارٍ البحث عن "${cleanInline(argument, 120)}".` : 'فُتح بحث المحادثة.'
      ), {
        action: 'search',
        clientAction: { name: 'search', query: cleanInline(argument, 120) }
      });
    case 'copy':
      return result('copy', pick(lang, 'Copied to your clipboard.', 'نُسخ إلى حافظتك.'), {
        action: 'copy',
        clientAction: { name: 'copy', text: cleanInline(context.replyText || '', 1800) }
      });
    case 'export':
      return result('export', pick(lang, 'Chat export started.', 'بدأ تصدير المحادثة.'), {
        action: 'export',
        clientAction: { name: 'export' }
      });
    case 'requestkey':
      // The key itself never travels through chat or this server: the
      // client action opens the WebRTC Data Channel hand-off, where the
      // room host (or a server key holder) explicitly approves first.
      return result('requestkey', pick(lang, 'Requesting the encryption key…', 'جارٍ طلب مفتاح التشفير…'), {
        action: 'requestkey',
        clientAction: { name: 'requestkey' }
      });
    default:
      return failure(command.name, 'unknown', pick(lang, 'Unknown command.', 'أمر غير معروف.'));
  }
}

export default {
  COMMANDS,
  COMMAND_VERSION,
  parseCommand,
  findCommand,
  commandsForScope,
  executeCommand,
  cleanPlayUrl,
  cleanPlayAttachment,
  classifyPlayUrl,
  parseYouTubeId,
  evaluateExpression
};
