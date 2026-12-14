// Hush site-admin panel client (v15.15).
// Exchanges the admin key for a short-lived session token (sessionStorage
// only, this tab), then renders overview / sites / moderation / settings.
// Every user-visible string is set with textContent — never markup — so
// room names, feedback text and audit details cannot inject HTML.
import { initTheme } from './theme.js';

const TOKEN_KEY = 'hush:adminToken';
const LANG_KEY = 'hush:lang';

const STRINGS = {
  en: {
    lockEyebrow: 'Site admin',
    lockTitle: 'One panel for every Hush site.',
    lockHint:
      'Localhost, Render and Vercel — health, rooms, servers and feedback in one encrypted place. Enter the admin key to unlock.',
    keyLabel: 'Admin key',
    showKey: 'Show key',
    hideKey: 'Hide key',
    unlock: 'Unlock the panel',
    unlocking: 'Checking…',
    lockNote:
      'The key is checked on the server against a scrypt hash and is never stored in this browser. Your session token lives only in this tab (8 hours).',
    backHome: 'Back to Hush',
    adminBadge: 'Site admin',
    refresh: 'Refresh',
    lock: 'Lock',
    sites: 'Every site',
    announcement: 'Announcement & maintenance',
    announcementAr: 'Announcement (Arabic)',
    announcementEn: 'Announcement (English)',
    maintenance: 'Maintenance mode',
    maintenanceHint:
      'Blocks new rooms & servers with a “maintenance” response. Existing rooms keep working.',
    saveSettings: 'Publish',
    saving: 'Publishing…',
    saved: 'Published.',
    rooms: 'Rooms now',
    servers: 'Servers',
    feedback: 'Feedback moderation',
    runMaintenance: 'Run review cycle',
    reportsTab: 'Bug reports',
    suggestionsTab: 'Suggestions',
    audit: 'Audit log',
    footNote:
      'Actions here are reversible (close / reopen, ban / unban, fix / reopen). Nothing is permanently deleted from this panel, and every action is audit-logged.',
    kpiSites: 'Sites online',
    kpiRooms: 'Live rooms',
    kpiServers: 'Servers',
    kpiMembers: 'Members total',
    kpiReports: 'Open bug reports',
    kpiSuggestions: 'Open suggestions',
    kpiUptime: 'Uptime',
    online: 'Online',
    offline: 'Offline',
    unreachable: 'Unreachable',
    version: 'Version',
    latency: 'Latency',
    roomsWord: 'rooms',
    serversWord: 'servers',
    updatedAt: 'Updated {time}',
    noSites: 'No sites configured.',
    noRooms: 'No rooms right now.',
    noServers: 'No servers yet.',
    noReports: 'No bug reports.',
    noSuggestions: 'No suggestions yet.',
    noAudit: 'No audit entries yet.',
    participants: '{count} participants',
    messages: '{count} messages',
    created: 'Created {time}',
    lastActivity: 'Active {time}',
    hasPassword: 'Password',
    protectedRoom: 'Protected',
    closedPill: 'Closed by admin',
    openPill: 'Open',
    closeRoom: 'Close room',
    reopenRoom: 'Reopen room',
    members: 'Members',
    channels: 'channels',
    owner: 'Owner',
    banned: 'Banned',
    banMember: 'Ban',
    unban: 'Unban',
    bannedUntil: 'until {time}',
    permanent: 'Permanent',
    e2eeOn: 'E2EE on',
    fixReport: 'Mark fixed',
    reopenReport: 'Reopen',
    approveSuggestion: 'Approve',
    reopenSuggestion: 'Reopen',
    votes: '{count} votes',
    byAuthor: 'by {name}',
    status_open: 'Open',
    status_fixed: 'Fixed',
    status_approved: 'Approved',
    'status_pending-delete': 'Pending delete',
    checked: 'Checked',
    invalidKey: 'That key did not match. Check it and try again.',
    sessionExpired: 'Your admin session expired or was locked elsewhere. Enter the key again.',
    loadFailed: 'Could not load panel data. Use Refresh to retry.',
    actionFailed: 'That action failed ({error}). Nothing was changed — try again.',
    askBanMinutes: 'Ban duration in minutes (1–43200). Leave 1440 for 24 hours:',
    invalidMinutes: 'Enter a whole number of minutes between 1 and 43200.',
    confirmCloseRoom: 'Close room {code}? People inside will be disconnected and new joins refused. History is kept and you can reopen it any time.',
    confirmReopenRoom: 'Reopen room {code}? Anyone with the code can join again.',
    confirmBan: 'Ban {name} from this server for {minutes} minutes?',
    confirmUnban: 'Remove the ban for {name} on this server?',
    confirmFix: 'Mark this bug report as fixed?',
    confirmReopenItem: 'Reopen this item?',
    confirmApprove: 'Approve this suggestion? It becomes a published feature.',
    confirmMaintenanceRun: 'Run the feedback review cycle now?',
    unknownError: 'unknown error',
    never: '—'
  },
  ar: {
    lockEyebrow: 'إدارة الموقع',
    lockTitle: 'لوحة واحدة لكل مواقع Hush.',
    lockHint:
      'المحلي وRender وVercel — الصحة والغرف والسيرفرات والملاحظات في مكان مشفّر واحد. أدخل مفتاح الإدارة للفتح.',
    keyLabel: 'مفتاح الإدارة',
    showKey: 'إظهار المفتاح',
    hideKey: 'إخفاء المفتاح',
    unlock: 'فتح اللوحة',
    unlocking: 'جارٍ التحقق…',
    lockNote:
      'يُتحقق من المفتاح على الخادم مقابل بصمة scrypt ولا يُحفظ أبدًا في هذا المتصفح. رمز الجلسة يعيش في هذا التبويب فقط (8 ساعات).',
    backHome: 'العودة إلى Hush',
    adminBadge: 'إدارة الموقع',
    refresh: 'تحديث',
    lock: 'قفل',
    sites: 'كل المواقع',
    announcement: 'الإعلان والصيانة',
    announcementAr: 'الإعلان (بالعربية)',
    announcementEn: 'الإعلان (بالإنجليزية)',
    maintenance: 'وضع الصيانة',
    maintenanceHint:
      'يمنع إنشاء غرف وسيرفرات جديدة بردّ «صيانة». الغرف الموجودة تستمر في العمل.',
    saveSettings: 'نشر',
    saving: 'جارٍ النشر…',
    saved: 'تم النشر.',
    rooms: 'الغرف الآن',
    servers: 'السيرفرات',
    feedback: 'إشراف الملاحظات',
    runMaintenance: 'تشغيل دورة المراجعة',
    reportsTab: 'بلاغات الأعطال',
    suggestionsTab: 'الاقتراحات',
    audit: 'سجل التدقيق',
    footNote:
      'الإجراءات هنا قابلة للعكس (إغلاق / إعادة فتح، حظر / إلغاء حظر، إصلاح / إعادة فتح). لا يُحذف شيء نهائيًا من هذه اللوحة، وكل إجراء يُسجَّل في التدقيق.',
    kpiSites: 'المواقع المتصلة',
    kpiRooms: 'الغرف النشطة',
    kpiServers: 'السيرفرات',
    kpiMembers: 'إجمالي الأعضاء',
    kpiReports: 'بلاغات مفتوحة',
    kpiSuggestions: 'اقتراحات مفتوحة',
    kpiUptime: 'وقت التشغيل',
    online: 'متصل',
    offline: 'غير متصل',
    unreachable: 'لا يمكن الوصول',
    version: 'الإصدار',
    latency: 'زمن الاستجابة',
    roomsWord: 'غرف',
    serversWord: 'سيرفرات',
    updatedAt: 'آخر تحديث {time}',
    noSites: 'لا مواقع مُهيّأة.',
    noRooms: 'لا غرف الآن.',
    noServers: 'لا سيرفرات بعد.',
    noReports: 'لا بلاغات أعطال.',
    noSuggestions: 'لا اقتراحات بعد.',
    noAudit: 'لا إدخالات تدقيق بعد.',
    participants: '{count} مشارك',
    messages: '{count} رسالة',
    created: 'أُنشئت {time}',
    lastActivity: 'آخر نشاط {time}',
    hasPassword: 'بكلمة مرور',
    protectedRoom: 'محمية',
    closedPill: 'مغلقة من الإدارة',
    openPill: 'مفتوحة',
    closeRoom: 'إغلاق الغرفة',
    reopenRoom: 'إعادة فتح الغرفة',
    members: 'الأعضاء',
    channels: 'قنوات',
    owner: 'المالك',
    banned: 'المحظورون',
    banMember: 'حظر',
    unban: 'إلغاء الحظر',
    bannedUntil: 'حتى {time}',
    permanent: 'دائم',
    e2eeOn: 'تشفير طرف لطرف',
    fixReport: 'تعليم كمُصلَح',
    reopenReport: 'إعادة فتح',
    approveSuggestion: 'اعتماد',
    reopenSuggestion: 'إعادة فتح',
    votes: '{count} صوت',
    byAuthor: 'من {name}',
    status_open: 'مفتوح',
    status_fixed: 'تم إصلاحه',
    status_approved: 'معتمد',
    'status_pending-delete': 'بانتظار الحذف',
    checked: 'تمت مراجعته',
    invalidKey: 'المفتاح غير مطابق. تحقق منه وحاول مجددًا.',
    sessionExpired: 'انتهت جلستك الإدارية أو قُفلت من مكان آخر. أدخل المفتاح مجددًا.',
    loadFailed: 'تعذّر تحميل بيانات اللوحة. استخدم «تحديث» للمحاولة مجددًا.',
    actionFailed: 'فشل الإجراء ({error}). لم يتغير شيء — حاول مجددًا.',
    askBanMinutes: 'مدة الحظر بالدقائق (1–43200). اترك 1440 مقابل 24 ساعة:',
    invalidMinutes: 'أدخل عدد دقائق صحيحًا بين 1 و43200.',
    confirmCloseRoom: 'إغلاق الغرفة {code}؟ سيُفصل الموجودون بداخلها وتُرفض الانضمامات الجديدة. يُحفظ التاريخ ويمكنك إعادة الفتح في أي وقت.',
    confirmReopenRoom: 'إعادة فتح الغرفة {code}؟ سيتمكن كل من يملك الرمز من الانضمام مجددًا.',
    confirmBan: 'حظر {name} من هذا السيرفر لمدة {minutes} دقيقة؟',
    confirmUnban: 'إزالة الحظر عن {name} في هذا السيرفر؟',
    confirmFix: 'تعليم بلاغ العطل هذا كمُصلَح؟',
    confirmReopenItem: 'إعادة فتح هذا العنصر؟',
    confirmApprove: 'اعتماد هذا الاقتراح؟ سيصبح ميزة منشورة.',
    confirmMaintenanceRun: 'تشغيل دورة مراجعة الملاحظات الآن؟',
    unknownError: 'خطأ غير معروف',
    never: '—'
  }
};

const $ = (selector, root = document) => root.querySelector(selector);

function storageGet(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function storageSet(key, value) {
  try { window.localStorage.setItem(key, value); } catch { /* private mode */ }
}
function sessionGet(key) {
  try { return window.sessionStorage.getItem(key); } catch { return null; }
}
function sessionSet(key, value) {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch { /* private mode */ }
}

function detectLang() {
  const fromDoc = String(document.documentElement.lang || '').toLowerCase();
  if (fromDoc.startsWith('ar')) return 'ar';
  const stored = storageGet(LANG_KEY);
  if (stored === 'ar' || stored === 'en') return stored;
  return String(navigator.language || 'en').toLowerCase().startsWith('ar') ? 'ar' : 'en';
}

let lang = detectLang();
let token = sessionGet(TOKEN_KEY) || '';
let overview = null;
let sites = [];
let feedbackTab = 'reports';
let refreshTimer = null;
let settingsDirty = false;

function t(key, vars = {}) {
  const dict = STRINGS[lang] || STRINGS.en;
  const template = dict[key] ?? STRINGS.en[key] ?? key;
  return String(template).replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match);
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function pill(text, modifier = '') {
  return make('span', `pill${modifier ? ` ${modifier}` : ''}`, text);
}

function fmtDateTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return t('never');
  try {
    return new Intl.DateTimeFormat(lang === 'ar' ? 'ar' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(Number(ts)));
  } catch {
    return t('never');
  }
}

function fmtUptime(sec) {
  const total = Math.max(0, Math.trunc(Number(sec) || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function applyLanguage(next, save = true) {
  lang = next === 'ar' ? 'ar' : 'en';
  if (save) storageSet(LANG_KEY, lang);
  const root = document.documentElement;
  root.lang = lang;
  root.dir = lang === 'ar' ? 'rtl' : 'ltr';
  root.dataset.lang = lang;
  for (const node of document.querySelectorAll('[data-t]')) {
    const key = node.getAttribute('data-t');
    if (key && STRINGS[lang][key]) node.textContent = STRINGS[lang][key];
  }
  for (const node of document.querySelectorAll('[data-t-title]')) {
    const key = node.getAttribute('data-t-title');
    if (key && STRINGS[lang][key]) {
      node.setAttribute('title', STRINGS[lang][key]);
      node.setAttribute('aria-label', STRINGS[lang][key]);
    }
  }
  const otherLabel = lang === 'ar' ? 'English' : 'العربية';
  for (const label of document.querySelectorAll('[data-lang-label]')) {
    label.textContent = otherLabel;
  }
  if (overview) renderAll(false);
}

function showAppError(message) {
  const box = $('#app-error');
  if (!box) return;
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

function setUnlockError(message) {
  const box = $('#unlock-error');
  if (!box) return;
  if (!message) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = message;
  box.hidden = false;
}

async function api(path, { method = 'GET', body = null, useAuth = true } = {}) {
  const headers = {};
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (useAuth && token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`/api/admin${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== null ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 401 && useAuth) {
    lockPanel(true);
    const err = new Error('admin-session-required');
    err.status = 401;
    throw err;
  }
  return { status: res.status, ok: res.ok, data };
}

function lockPanel(expired = false) {
  token = '';
  sessionSet(TOKEN_KEY, '');
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  const appView = $('#app-view');
  const lockView = $('#lock-view');
  if (appView) appView.hidden = true;
  if (lockView) lockView.hidden = false;
  const keyInput = $('#admin-key');
  if (keyInput) keyInput.value = '';
  if (expired) setUnlockError(t('sessionExpired'));
  else setUnlockError('');
  if (keyInput) keyInput.focus({ preventScroll: true });
}

function showApp() {
  setUnlockError('');
  showAppError('');
  const appView = $('#app-view');
  const lockView = $('#lock-view');
  if (lockView) lockView.hidden = true;
  if (appView) appView.hidden = false;
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    loadAll(false).catch(() => { /* keep last good render */ });
  }, 30_000);
}

async function loadAll(force = false) {
  const [overviewRes, sitesRes] = await Promise.all([
    api('/overview'),
    api(`/sites${force ? '?force=1' : ''}`)
  ]);
  if (!overviewRes.ok || !overviewRes.data?.ok) throw new Error(t('loadFailed'));
  overview = overviewRes.data;
  if (sitesRes.ok && Array.isArray(sitesRes.data?.sites)) sites = sitesRes.data.sites;
  renderAll(true);
}

function renderAll(refreshSettings) {
  if (!overview) return;
  renderKpis();
  renderSites();
  if (refreshSettings) renderSettings();
  renderRooms();
  renderServers();
  renderFeedback();
  renderAudit();
}

function renderKpis() {
  const wrap = $('#kpis');
  if (!wrap) return;
  const health = overview.health || {};
  const feedbackStats = health.feedback || overview.feedbackStats || {};
  const onlineSites = sites.filter((s) => s.online).length;
  const openSuggestions = Array.isArray(overview.feedback?.suggestions)
    ? overview.feedback.suggestions.filter((s) => s.status === 'open').length
    : (feedbackStats.suggestions ?? '—');
  const items = [
    [onlineSites || sites.length ? `${onlineSites}/${sites.length || '—'}` : '—', t('kpiSites')],
    [health.rooms ?? '—', t('kpiRooms')],
    [health.servers ?? '—', t('kpiServers')],
    [health.membersTotal ?? '—', t('kpiMembers')],
    [feedbackStats.openReports ?? '—', t('kpiReports')],
    [openSuggestions ?? '—', t('kpiSuggestions')],
    [fmtUptime(health.uptimeSec), t('kpiUptime')]
  ];
  const cards = items.map(([value, label]) => {
    const card = make('div', 'kpi-card');
    card.append(make('div', 'kpi-value', value), make('div', 'kpi-label', label));
    return card;
  });
  wrap.replaceChildren(...cards);
}

function renderSites() {
  const grid = $('#sites-grid');
  if (!grid) return;
  const updated = $('#sites-updated');
  if (updated) updated.textContent = t('updatedAt', { time: fmtDateTime(Date.now()) });
  if (!sites.length) {
    grid.replaceChildren(make('p', 'empty-note', t('noSites')));
    return;
  }
  const cards = sites.map((site) => {
    const card = make('article', 'site-card');
    const head = make('div', 'site-card-head');
    const dot = make('span', `site-dot${site.online ? ' is-online' : ''}`);
    dot.setAttribute('aria-hidden', 'true');
    head.append(dot);
    const name = make('span', 'site-name', site.name || site.id || site.url || '');
    head.append(name);
    head.append(pill(site.online ? t('online') : t('offline'), site.online ? 'is-ok' : 'is-danger'));
    card.append(head);

    if (site.url) {
      const link = make('a', 'site-url', site.url);
      link.href = site.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      card.append(link);
    }

    const meta = make('div', 'site-meta');
    const metaItem = (label, value) => {
      const span = make('span', null, `${label}: ${value}`);
      meta.append(span);
    };
    const health = site.health || {};
    const summary = site.summary || {};
    const version = summary.version || health.version || '';
    if (version) metaItem(t('version'), version);
    if (site.online) {
      const latency = Number.isFinite(Number(site.latencyMs)) ? `${Math.round(Number(site.latencyMs))} ms` : '—';
      metaItem(t('latency'), latency);
      const roomCount = summary.roomsCount ?? health.rooms;
      if (roomCount !== undefined && roomCount !== null) metaItem(t('roomsWord'), roomCount);
      const serverCount = summary.serversCount ?? health.servers;
      if (serverCount !== undefined && serverCount !== null) metaItem(t('serversWord'), serverCount);
      const uptime = summary.uptimeSec ?? health.uptime;
      if (uptime !== undefined && uptime !== null) metaItem(t('kpiUptime'), fmtUptime(uptime));
    } else if (site.error) {
      metaItem(t('offline'), site.error === 'unreachable' ? t('unreachable') : site.error);
    }
    if (meta.children.length) card.append(meta);

    if (Array.isArray(summary.servers) && summary.servers.length) {
      const list = make('div', 'site-servers');
      for (const srv of summary.servers.slice(0, 12)) {
        list.append(make('span', 'row-meta', `${srv.name || srv.id} — ${srv.memberCount ?? 0}`));
      }
      card.append(list);
    }
    return card;
  });
  grid.replaceChildren(...cards);
}

function renderSettings() {
  const settings = overview?.settings || {};
  const arInput = $('#announcement-ar');
  const enInput = $('#announcement-en');
  const toggle = $('#maintenance-toggle');
  if (settingsDirty) return;
  if (arInput && document.activeElement !== arInput) arInput.value = settings.announcementAr || '';
  if (enInput && document.activeElement !== enInput) enInput.value = settings.announcementEn || '';
  if (toggle) toggle.checked = settings.maintenance === true;
}

async function runAction(fn, confirmText) {
  if (confirmText && !window.confirm(confirmText)) return false;
  try {
    await fn();
  } catch (error) {
    if (error?.status === 401) return false;
    showAppError(t('actionFailed', { error: error?.message || t('unknownError') }));
    return false;
  }
  showAppError('');
  await loadAll(false).catch(() => showAppError(t('loadFailed')));
  return true;
}

function actionButton(label, onClick, className = 'btn btn-quiet btn-sm') {
  const btn = make('button', className, label);
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await onClick(); }
    finally { btn.disabled = false; }
  });
  return btn;
}

function renderRooms() {
  const list = $('#rooms-list');
  const count = $('#rooms-count');
  if (!list) return;
  const rooms = Array.isArray(overview.rooms) ? overview.rooms : [];
  if (count) count.textContent = String(rooms.length);
  if (!rooms.length) {
    list.replaceChildren(make('p', 'empty-note', t('noRooms')));
    return;
  }
  const cards = rooms.map((room) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');
    head.append(make('span', 'row-title', room.name || room.code || ''));
    if (room.name && room.code) head.append(make('span', 'row-code', room.code));
    head.append(pill(room.adminClosed ? t('closedPill') : t('openPill'), room.adminClosed ? 'is-danger' : 'is-ok'));
    if (room.hasPassword) head.append(pill(t('hasPassword')));
    if (room.protected) head.append(pill(t('protectedRoom')));
    card.append(head);

    const meta = make('div', 'row-meta');
    const parts = [
      t('participants', { count: room.participants ?? 0 }),
      t('messages', { count: room.messages ?? 0 })
    ];
    if (room.createdAt) parts.push(t('created', { time: fmtDateTime(room.createdAt) }));
    if (room.lastActivity) parts.push(t('lastActivity', { time: fmtDateTime(room.lastActivity) }));
    if (room.bannedCount) parts.push(`${t('banned')}: ${room.bannedCount}`);
    meta.textContent = parts.join(' · ');
    card.append(meta);

    if (Array.isArray(room.participantNames) && room.participantNames.length) {
      card.append(make('div', 'row-meta', room.participantNames.join(', ')));
    }

    const actions = make('div', 'row-actions');
    const closed = room.adminClosed === true;
    actions.append(actionButton(closed ? t('reopenRoom') : t('closeRoom'), async () => {
      const confirmText = closed
        ? t('confirmReopenRoom', { code: room.code })
        : t('confirmCloseRoom', { code: room.code });
      await runAction(async () => {
        const res = await api(`/rooms/${encodeURIComponent(room.code)}/close`, {
          method: 'POST',
          body: { closed: !closed }
        });
        if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
      }, confirmText);
    }, closed ? 'btn btn-primary btn-sm' : 'btn btn-quiet btn-sm'));
    card.append(actions);
    return card;
  });
  list.replaceChildren(...cards);
}

function renderServers() {
  const list = $('#servers-list');
  const count = $('#servers-count');
  if (!list) return;
  const servers = Array.isArray(overview.servers) ? overview.servers : [];
  if (count) count.textContent = String(servers.length);
  if (!servers.length) {
    list.replaceChildren(make('p', 'empty-note', t('noServers')));
    return;
  }
  const cards = servers.map((server) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');
    head.append(make('span', 'row-title', server.name || server.id || ''));
    if (server.e2ee?.enabled) head.append(pill(t('e2eeOn')));
    card.append(head);

    const meta = make('div', 'row-meta');
    const metaParts = [
      `${t('members')}: ${server.memberCount ?? 0}`,
      `${server.channels?.length ?? 0} ${t('channels')}`
    ];
    if (server.ownerName) metaParts.push(`${t('owner')}: ${server.ownerName}`);
    if (server.createdAt) metaParts.push(t('created', { time: fmtDateTime(server.createdAt) }));
    meta.textContent = metaParts.join(' · ');
    card.append(meta);
    if (server.description) card.append(make('div', 'row-meta', server.description));

    const members = Array.isArray(server.members) ? server.members : [];
    if (members.length) {
      const membersTitle = make('div', 'row-meta', t('members'));
      card.append(membersTitle);
      for (const member of members) {
        const row = make('div', 'row-head');
        const isOwner = Boolean(server.ownerDeviceId && member.deviceId === server.ownerDeviceId);
        row.append(make('span', 'row-title', member.name || member.deviceId || ''));
        if (isOwner) row.append(pill(t('owner')));
        if (!isOwner && member.deviceId) {
          const actions = make('div', 'row-actions');
          actions.append(actionButton(t('banMember'), async () => {
            const raw = window.prompt(t('askBanMinutes'), '1440');
            if (raw === null) return;
            const minutes = Math.trunc(Number(raw));
            if (!Number.isFinite(minutes) || minutes < 1 || minutes > 43200) {
              showAppError(t('invalidMinutes'));
              return;
            }
            await runAction(async () => {
              const res = await api(`/servers/${encodeURIComponent(server.id)}/ban`, {
                method: 'POST',
                body: { deviceId: member.deviceId, name: member.name || '', minutes }
              });
              if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
            }, t('confirmBan', { name: member.name || member.deviceId, minutes }));
          }));
          row.append(actions);
        }
        card.append(row);
      }
    }

    const banned = Array.isArray(server.banned) ? server.banned : [];
    if (banned.length) {
      card.append(make('div', 'row-meta', t('banned')));
      for (const entry of banned) {
        const row = make('div', 'row-head');
        row.append(make('span', 'row-title', entry.name || entry.deviceId || ''));
        row.append(pill(entry.until ? t('bannedUntil', { time: fmtDateTime(entry.until) }) : t('permanent'), 'is-danger'));
        const actions = make('div', 'row-actions');
        actions.append(actionButton(t('unban'), async () => {
          await runAction(async () => {
            const res = await api(`/servers/${encodeURIComponent(server.id)}/unban`, {
              method: 'POST',
              body: { deviceId: entry.deviceId }
            });
            if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
          }, t('confirmUnban', { name: entry.name || entry.deviceId }));
        }));
        row.append(actions);
        card.append(row);
      }
    }
    return card;
  });
  list.replaceChildren(...cards);
}

function statusPill(status) {
  const key = `status_${status}`;
  const label = STRINGS[lang][key] || STRINGS.en[key] || String(status || '');
  const modifier = status === 'approved' || status === 'fixed' ? 'is-ok' : '';
  return pill(label, modifier);
}

function feedbackAction(action, id, confirmText) {
  return async () => {
    await runAction(async () => {
      const res = await api('/feedback/action', { method: 'POST', body: { action, id } });
      if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
    }, confirmText);
  };
}

function renderFeedback() {
  const list = $('#feedback-list');
  if (!list) return;
  const data = overview.feedback || {};
  const isReports = feedbackTab === 'reports';
  const items = isReports ? (data.reports || []) : (data.suggestions || []);
  if (!items.length) {
    list.replaceChildren(make('p', 'empty-note', t(isReports ? 'noReports' : 'noSuggestions')));
    return;
  }
  const cards = items.map((item) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');
    head.append(make('span', 'row-title', item.title || item.id || ''));
    if (item.status) head.append(statusPill(item.status));
    if (item.checked) head.append(pill(t('checked'), 'is-ok'));
    card.append(head);
    if (item.details) card.append(make('div', 'row-meta', item.details));
    const meta = make('div', 'row-meta');
    const parts = [];
    if (item.author) parts.push(t('byAuthor', { name: item.author }));
    if (!isReports) parts.push(t('votes', { count: item.voteCount ?? 0 }));
    if (item.code) parts.push(item.code);
    if (item.createdAt) parts.push(fmtDateTime(item.createdAt));
    meta.textContent = parts.join(' · ');
    card.append(meta);

    const actions = make('div', 'row-actions');
    if (isReports) {
      if (item.status === 'open') {
        actions.append(actionButton(t('fixReport'), feedbackAction('fix-report', item.id, t('confirmFix'))));
      } else if (item.status === 'fixed') {
        actions.append(actionButton(t('reopenReport'), feedbackAction('reopen-report', item.id, t('confirmReopenItem'))));
      }
    } else if (item.status === 'open') {
      actions.append(actionButton(t('approveSuggestion'), feedbackAction('approve-suggestion', item.id, t('confirmApprove'))));
    } else if (item.status === 'approved') {
      actions.append(actionButton(t('reopenSuggestion'), feedbackAction('reopen-suggestion', item.id, t('confirmReopenItem'))));
    }
    if (actions.children.length) card.append(actions);
    return card;
  });
  list.replaceChildren(...cards);
}

function renderAudit() {
  const list = $('#audit-list');
  if (!list) return;
  const entries = Array.isArray(overview.audit) ? overview.audit : [];
  if (!entries.length) {
    list.replaceChildren(make('p', 'empty-note', t('noAudit')));
    return;
  }
  const cards = entries.map((entry) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');
    head.append(make('span', 'row-title', entry.type || ''));
    if (entry.actor) head.append(pill(entry.actor));
    card.append(head);
    const detail = entry.detail || entry.roomCode || entry.serverId || '';
    if (detail) card.append(make('div', 'row-meta', detail));
    if (entry.at) card.append(make('div', 'row-meta', fmtDateTime(entry.at)));
    return card;
  });
  list.replaceChildren(...cards);
}

function bindTabs() {
  const tabReports = $('#tab-reports');
  const tabSuggestions = $('#tab-suggestions');
  const activate = (next) => {
    feedbackTab = next;
    for (const [btn, isActive] of [[tabReports, next === 'reports'], [tabSuggestions, next === 'suggestions']]) {
      if (!btn) continue;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-selected', String(isActive));
    }
    renderFeedback();
  };
  tabReports?.addEventListener('click', () => activate('reports'));
  tabSuggestions?.addEventListener('click', () => activate('suggestions'));
}

async function submitUnlock(event) {
  event.preventDefault();
  const input = $('#admin-key');
  const submit = $('#unlock-submit');
  const key = input?.value || '';
  if (!key) return;
  setUnlockError('');
  if (submit) {
    submit.disabled = true;
    const label = submit.querySelector('[data-t]');
    if (label) label.textContent = t('unlocking');
  }
  try {
    const res = await api('/unlock', { method: 'POST', body: { key }, useAuth: false });
    if (!res.ok || !res.data?.token) {
      setUnlockError(t('invalidKey'));
      return;
    }
    token = res.data.token;
    sessionSet(TOKEN_KEY, token);
    if (input) input.value = '';
    showApp();
    await loadAll(true).catch(() => showAppError(t('loadFailed')));
  } catch {
    setUnlockError(t('invalidKey'));
  } finally {
    if (submit) {
      submit.disabled = false;
      const label = submit.querySelector('[data-t]');
      if (label) label.textContent = t('unlock');
    }
  }
}

async function submitSettings(event) {
  event.preventDefault();
  const status = $('#settings-status');
  const button = event.target?.querySelector?.('button[type="submit"]');
  if (status) status.textContent = t('saving');
  if (button) button.disabled = true;
  try {
    const res = await api('/settings', {
      method: 'POST',
      body: {
        announcementAr: $('#announcement-ar')?.value || '',
        announcementEn: $('#announcement-en')?.value || '',
        maintenance: $('#maintenance-toggle')?.checked === true
      }
    });
    if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
    settingsDirty = false;
    if (res.data.settings && overview) overview.settings = res.data.settings;
    if (status) status.textContent = t('saved');
    showAppError('');
  } catch (error) {
    if (error?.status !== 401) showAppError(t('actionFailed', { error: error?.message || t('unknownError') }));
    if (status) status.textContent = '';
  } finally {
    if (button) button.disabled = false;
  }
}

function init() {
  initTheme();
  applyLanguage(lang, false);

  const toggleLang = () => applyLanguage(lang === 'ar' ? 'en' : 'ar', true);
  for (const id of ['#lang-toggle-lock', '#lang-toggle']) {
    const btn = $(id);
    if (btn) btn.addEventListener('click', toggleLang);
  }

  const keyInput = $('#admin-key');
  const keyToggle = $('#key-toggle');
  keyToggle?.addEventListener('click', () => {
    if (!keyInput) return;
    const showing = keyInput.type === 'text';
    keyInput.type = showing ? 'password' : 'text';
    const label = showing ? t('showKey') : t('hideKey');
    keyToggle.setAttribute('title', label);
    keyToggle.setAttribute('aria-label', label);
    keyInput.focus({ preventScroll: true });
  });

  $('#unlock-form')?.addEventListener('submit', submitUnlock);
  $('#settings-form')?.addEventListener('submit', submitSettings);
  $('#lock-btn')?.addEventListener('click', () => lockPanel(false));
  $('#refresh-btn')?.addEventListener('click', async () => {
    await loadAll(true).catch(() => showAppError(t('loadFailed')));
  });
  $('#feedback-maintain')?.addEventListener('click', async () => {
    await runAction(async () => {
      const res = await api('/feedback/action', {
        method: 'POST',
        body: { action: 'run-maintenance', id: '' }
      });
      if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
    }, t('confirmMaintenanceRun'));
  });

  for (const selector of ['#announcement-ar', '#announcement-en', '#maintenance-toggle']) {
    const field = $(selector);
    field?.addEventListener('input', () => {
      settingsDirty = true;
      const status = $('#settings-status');
      if (status && status.textContent === t('saved')) status.textContent = '';
    });
    field?.addEventListener('change', () => { settingsDirty = true; });
  }

  bindTabs();

  if (token) {
    (async () => {
      try {
        const res = await api('/session');
        if (res.ok) {
          showApp();
          await loadAll(false).catch(() => showAppError(t('loadFailed')));
        }
      } catch { /* api() already locked the panel on 401 */ }
    })();
  } else if (keyInput) {
    keyInput.focus({ preventScroll: true });
  }
}

init();



