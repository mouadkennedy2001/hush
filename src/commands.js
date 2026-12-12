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

export const COMMAND_VERSION = '1.2.0';
export const MAX_COMMAND_TEXT = 1800;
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

const CATALOG = Object.freeze([
  {
    name: 'help', aliases: ['commands'], scope: ['room', 'server'],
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
  return Math.min(MAX_REMIND_MS, Math.max(0, amount * multiplier));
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
  parseYouTubeId
};
