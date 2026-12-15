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
    pageTitle: 'Hush — Site Admin',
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
      'Moderation is reversible (close / reopen, ban / unban, fix / reopen). Permanent deletes (accounts, files) demand a typed confirmation, and every action is audit-logged.',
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
    stats: 'Activity — last 14 days',
    chartAccounts: 'New accounts per day',
    chartAudit: 'Admin actions per day',
    totalsLine: 'Accounts {accounts} · disabled {disabled} · verified {verified} · devices {devices} · files {files} ({bytes})',
    accounts: 'Registered accounts',
    guestDevices: 'Guest devices',
    files: 'Uploaded files',
    usageByOwner: 'Storage by owner',
    recentFiles: 'Files',
    search: 'Search',
    searchAccountsPh: 'Email or id…',
    searchFilesPh: 'File, room, server…',
    searchRoomsPh: 'Name or code…',
    searchServersPh: 'Name, owner…',
    searchFeedbackPh: 'Title, details, author…',
    searchAuditPh: 'Type or detail…',
    fileTypeFilter: 'Type',
    allTypes: 'All',
    typeRoom: 'Rooms',
    typeServer: 'Servers',
    typeProfile: 'Profiles',
    ownerRoom: 'Room',
    ownerServer: 'Server',
    ownerProfile: 'Profile picture',
    remoteStorage: 'Supabase Storage',
    totalStorage: 'Total stored: {bytes} across {count} files',
    noAccounts: 'No accounts registered on this site yet.',
    noGuestDevices: 'No guest devices.',
    noFiles: 'No uploaded files found.',
    noUsage: 'Nothing stored yet.',
    disabledPill: 'Disabled',
    verifiedPill: 'Email verified',
    unverifiedPill: 'Not verified',
    revokedPill: 'Revoked',
    lastSeen: 'Last seen {time}',
    devicesWord: 'devices',
    sessionsWord: 'active sessions',
    keyEpoch: 'key epoch',
    disableAccount: 'Disable',
    enableAccount: 'Enable',
    revokeSessions: 'Revoke all sessions',
    verifyEmail: 'Mark verified',
    unverifyEmail: 'Remove verification',
    changeEmail: 'Change email',
    resetPassword: 'Reset password',
    deleteAccount: 'Delete forever',
    revokeDevice: 'Revoke device',
    deleteFile: 'Delete file',
    confirmDisable: 'Disable {email}? They will be signed out everywhere and cannot log in until re-enabled.',
    confirmEnable: 'Re-enable {email}? They can log in again.',
    confirmRevokeSessions: 'Revoke every session for {email}? All their devices will be signed out.',
    confirmVerify: 'Mark {email} as verified?',
    confirmUnverify: 'Remove the verified mark from {email}?',
    confirmRevokeDevice: 'Revoke device {device}? Its sessions die immediately.',
    confirmDeleteFile: 'Permanently delete {path} ({size})? This cannot be undone.',
    newEmailLabel: 'New email address',
    newPasswordLabel: 'New password (8+ characters)',
    confirmEmailLabel: 'Type the account email to confirm',
    deleteAccountWarn: '{email} will be permanently deleted with all sessions, devices and profile pictures. This cannot be undone.',
    passwordTooShort: 'The password must be at least 8 characters.',
    emailInvalid: 'Enter a valid email address.',
    emailMismatch: 'That does not match the account email.',
    cancel: 'Cancel',
    alertSiteDown: '{name} is offline right now.',
    alertSiteBack: '{name} is back online.',
    alertSlowSite: '{name} is responding slowly ({ms} ms).',
    alertTitle: 'Site health',
    peerKeyMissing: 'This site has no HUSH_ADMIN_KEY configured, so accounts and files cannot be managed remotely. Set it in that deployment\'s environment (same key as here).',
    accountsLoadFailed: 'Could not load accounts for this site.',
    filesLoadFailed: 'Could not load files for this site.',
    errAccountNotFound: 'Account not found on this site.',
    errInvalidAction: 'Unknown action.',
    errDeleteConfirmation: 'Type the account email exactly to confirm deletion.',
    errAdminSecret: 'SUPABASE_SECRET_KEY is required on this site for this action.',
    errUnauthenticated: 'Session expired — unlock the panel again.',
    bytes: '{value} B',
    guestWord: 'Guest',
    never: '—',
    ownerBadgeAdmin: 'Admin',
    ownerBadgeDeveloper: 'Developer',
    quicknavLabel: 'Panel sections',
    feedbackStatusFilter: 'Status',
    allStatuses: 'All',
    feedbackReplyFilter: 'Owner reply',
    replyAny: 'Any',
    replyWith: 'With reply',
    replyWithout: 'No reply',
    countsLine: 'Total {total} · Open {open} · With reply {replies}',
    replyToggle: 'Reply',
    replySave: 'Save reply',
    replyClear: 'Delete reply',
    replyEnLabel: 'Reply (English)',
    replyArLabel: 'Reply (Arabic)',
    replyEnPh: 'English text (optional if Arabic is filled)…',
    replyArPh: 'Arabic text (optional if English is filled)…',
    replyEmpty: 'Write the reply in at least one language.',
    replySaved: 'Reply saved.',
    deleteSuggestion: 'Delete',
    confirmDeleteSuggestion: 'Delete this suggestion? Undo can restore it with its votes for a while.',
    bulkFixSelected: 'Mark fixed',
    bulkApproveSelected: 'Approve',
    bulkDeleteSelected: 'Delete selected',
    bulkClear: 'Clear selection',
    selectedCount: '{count} selected',
    selectItem: 'Select this item',
    undo: 'Undo',
    undoDone: 'Undone.',
    done: 'Done.',
    dismiss: 'Dismiss'
  },
  ar: {
    pageTitle: 'Hush — إدارة الموقع',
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
      'الإشراف قابل للعكس (إغلاق / إعادة فتح، حظر / إلغاء حظر، إصلاح / إعادة فتح). الحذف النهائي (حسابات وملفات) يتطلب تأكيدًا كتابيًا، وكل إجراء يُسجَّل في التدقيق.',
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
    stats: 'النشاط — آخر 14 يومًا',
    chartAccounts: 'حسابات جديدة يوميًا',
    chartAudit: 'إجراءات إدارية يوميًا',
    totalsLine: 'حسابات {accounts} · معطّلة {disabled} · موثّقة {verified} · أجهزة {devices} · ملفات {files} ({bytes})',
    accounts: 'الحسابات المسجّلة',
    guestDevices: 'أجهزة الضيوف',
    files: 'الملفات المرفوعة',
    usageByOwner: 'التخزين حسب المالك',
    recentFiles: 'الملفات',
    search: 'بحث',
    searchAccountsPh: 'البريد أو المعرّف…',
    searchFilesPh: 'ملف، غرفة، سيرفر…',
    searchRoomsPh: 'الاسم أو الرمز…',
    searchServersPh: 'الاسم، المالك…',
    searchFeedbackPh: 'العنوان، التفاصيل، المؤلف…',
    searchAuditPh: 'النوع أو التفاصيل…',
    fileTypeFilter: 'النوع',
    allTypes: 'الكل',
    typeRoom: 'الغرف',
    typeServer: 'السيرفرات',
    typeProfile: 'الصور الشخصية',
    ownerRoom: 'غرفة',
    ownerServer: 'سيرفر',
    ownerProfile: 'صورة شخصية',
    remoteStorage: 'تخزين Supabase',
    totalStorage: 'المخزَّن إجمالًا: {bytes} عبر {count} ملفًا',
    noAccounts: 'لا حسابات مسجّلة على هذا الموقع بعد.',
    noGuestDevices: 'لا أجهزة ضيوف.',
    noFiles: 'لا ملفات مرفوعة.',
    noUsage: 'لا شيء مخزَّن بعد.',
    disabledPill: 'معطّل',
    verifiedPill: 'بريد موثّق',
    unverifiedPill: 'غير موثّق',
    revokedPill: 'ملغي',
    lastSeen: 'آخر ظهور {time}',
    devicesWord: 'أجهزة',
    sessionsWord: 'جلسات نشطة',
    keyEpoch: 'عصر المفاتيح',
    disableAccount: 'تعطيل',
    enableAccount: 'تفعيل',
    revokeSessions: 'إلغاء كل الجلسات',
    verifyEmail: 'تعليم كموثّق',
    unverifyEmail: 'إزالة التوثيق',
    changeEmail: 'تغيير البريد',
    resetPassword: 'إعادة تعيين كلمة المرور',
    deleteAccount: 'حذف نهائي',
    revokeDevice: 'إلغاء الجهاز',
    deleteFile: 'حذف الملف',
    confirmDisable: 'تعطيل {email}؟ سيُخرَج من كل أجهزته ولن يستطيع الدخول حتى إعادة تفعيله.',
    confirmEnable: 'إعادة تفعيل {email}؟ سيتمكن من الدخول مجددًا.',
    confirmRevokeSessions: 'إلغاء كل جلسات {email}؟ ستُخرَج كل أجهزته.',
    confirmVerify: 'تعليم {email} كموثّق؟',
    confirmUnverify: 'إزالة علامة التوثيق عن {email}؟',
    confirmRevokeDevice: 'إلغاء الجهاز {device}؟ ستنتهي جلساته فورًا.',
    confirmDeleteFile: 'حذف {path} نهائيًا ({size})؟ لا يمكن التراجع.',
    newEmailLabel: 'عنوان البريد الجديد',
    newPasswordLabel: 'كلمة المرور الجديدة (8+ أحرف)',
    confirmEmailLabel: 'اكتب بريد الحساب للتأكيد',
    deleteAccountWarn: 'سيُحذف {email} نهائيًا مع كل جلساته وأجهزته وصوره الشخصية. لا يمكن التراجع.',
    passwordTooShort: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.',
    emailInvalid: 'أدخل عنوان بريد صالحًا.',
    emailMismatch: 'لا يطابق بريد الحساب.',
    cancel: 'إلغاء',
    alertSiteDown: '{name} غير متصل الآن.',
    alertSiteBack: 'عاد {name} متصلًا.',
    alertSlowSite: '{name} يستجيب ببطء ({ms} مللي ثانية).',
    alertTitle: 'صحة المواقع',
    peerKeyMissing: 'هذا الموقع بلا HUSH_ADMIN_KEY مُهيّأ، فلا يمكن إدارة حساباته وملفاته عن بُعد. اضبطه في بيئة ذلك النشر (نفس مفتاح هذا الموقع).',
    accountsLoadFailed: 'تعذّر تحميل حسابات هذا الموقع.',
    filesLoadFailed: 'تعذّر تحميل ملفات هذا الموقع.',
    errAccountNotFound: 'الحساب غير موجود على هذا الموقع.',
    errInvalidAction: 'إجراء غير معروف.',
    errDeleteConfirmation: 'اكتب بريد الحساب حرفيًا لتأكيد الحذف.',
    errAdminSecret: 'مطلوب SUPABASE_SECRET_KEY على هذا الموقع لهذا الإجراء.',
    errUnauthenticated: 'انتهت الجلسة — افتح اللوحة مجددًا.',
    bytes: '{value} بايت',
    guestWord: 'ضيف',
    never: '—',
    ownerBadgeAdmin: 'أدمن',
    ownerBadgeDeveloper: 'مطوّر',
    quicknavLabel: 'أقسام اللوحة',
    feedbackStatusFilter: 'الحالة',
    allStatuses: 'الكل',
    feedbackReplyFilter: 'رد المالك',
    replyAny: 'الكل',
    replyWith: 'يوجد رد',
    replyWithout: 'بدون رد',
    countsLine: 'الإجمالي {total} · المفتوح {open} · مع رد {replies}',
    replyToggle: 'رد',
    replySave: 'حفظ الرد',
    replyClear: 'حذف الرد',
    replyEnLabel: 'الرد (بالإنجليزية)',
    replyArLabel: 'الرد (بالعربية)',
    replyEnPh: 'النص الإنجليزي (اختياري إذا مُلئت العربية)…',
    replyArPh: 'النص العربي (اختياري إذا مُلئت الإنجليزية)…',
    replyEmpty: 'اكتب الرد بلغة واحدة على الأقل.',
    replySaved: 'تم حفظ الرد.',
    deleteSuggestion: 'حذف',
    confirmDeleteSuggestion: 'حذف هذا الاقتراح؟ يمكن التراجع واستعادته مع أصواته لفترة.',
    bulkFixSelected: 'تعليم كمُصلَح',
    bulkApproveSelected: 'اعتماد',
    bulkDeleteSelected: 'حذف المحدد',
    bulkClear: 'إلغاء التحديد',
    selectedCount: 'تم تحديد {count}',
    selectItem: 'تحديد هذا العنصر',
    undo: 'تراجع',
    undoDone: 'تم التراجع.',
    done: 'تم.',
    dismiss: 'تجاهل'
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
/* v15.16: accounts / files / stats sections + instant health alerts. */
let accountsData = null;
let accountsSite = 'current';
let filesData = null;
let filesSite = 'current';
let statsData = null;
let prevSiteState = null;
const activeAlerts = new Map();
const searchValues = { rooms: '', servers: '', feedback: '', audit: '', accounts: '', files: '' };
const debounceTimers = {};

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

function fmtBytes(bytes) {
  let value = Math.max(0, Number(bytes) || 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  const shown = unit === 0 ? String(Math.round(value)) : value.toFixed(value >= 10 ? 1 : 2).replace(/\.?0+$/, '');
  return t('bytes', { value: `${shown} ${units[unit]}` });
}

function errorText(code) {
  const map = {
    'peer-key-not-configured': 'peerKeyMissing',
    'account-not-found': 'errAccountNotFound',
    'invalid-action': 'errInvalidAction',
    'delete-confirmation-required': 'errDeleteConfirmation',
    'admin-secret-required': 'errAdminSecret',
    'admin-session-required': 'errUnauthenticated'
  };
  const key = map[String(code || '')];
  return key ? t(key) : String(code || t('unknownError'));
}

function matchesQuery(parts, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return parts.filter(Boolean).join(' ').toLowerCase().includes(q);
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
  for (const node of document.querySelectorAll('[data-t-ph]')) {
    const key = node.getAttribute('data-t-ph');
    if (key && STRINGS[lang][key]) node.setAttribute('placeholder', STRINGS[lang][key]);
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
  renderIdentity();
  document.title = t('pageTitle');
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
    // Don't re-render (which would drop focus) while the owner is typing a reply.
    const active = document.activeElement;
    if (active && active.closest && active.closest('.admin-reply-form')) return;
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
  loadStats().catch(() => { /* section degrades alone */ });
  loadAccounts().catch(() => { /* section degrades alone */ });
  loadFiles().catch(() => { /* section degrades alone */ });
}

function renderAll(refreshSettings) {
  if (!overview) return;
  renderKpis();
  renderSites();
  renderHealthAlerts();
  renderSiteTabs();
  renderStats();
  renderAccounts();
  renderFiles();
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
      // v15.23 review: only http(s) URLs become clickable hrefs — a
      // javascript: site url must stay inert text.
      let safeHref = '';
      try {
        const parsed = new URL(site.url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') safeHref = site.url;
      } catch { /* leave text-only */ }
      if (safeHref) link.href = safeHref;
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
    showAppError(t('actionFailed', { error: errorText(error?.message) }));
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
  const rooms = (Array.isArray(overview.rooms) ? overview.rooms : [])
    .filter((room) => matchesQuery([room.name, room.code, (room.participantNames || []).join(' ')], searchValues.rooms));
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
  const servers = (Array.isArray(overview.servers) ? overview.servers : [])
    .filter((server) => matchesQuery([server.name, server.id, server.ownerName, server.description, (server.members || []).map((m) => m.name).join(' ')], searchValues.servers));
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

/* ---------- Feedback: filters, owner replies, bulk actions, undo ---------- */

let feedbackStatusFilter = 'all';
let feedbackReplyFilter = 'all';
const selectedFeedback = new Set();
let openReplyId = null; // feedback item whose reply form is open (survives auto-refresh re-renders)
const replyDrafts = {}; // id -> { textEn, textAr } unsaved reply text while the form is open
let undoTimer = null;
let undoPayload = null; // reverse calls for the last feedback action

function findFeedbackItem(id) {
  const data = overview?.feedback || {};
  return [...(data.suggestions || []), ...(data.reports || [])].find((item) => item.id === id) || null;
}

async function callFeedbackAction(action, id, extra = {}) {
  const res = await api('/feedback/action', { method: 'POST', body: { action, id, ...extra } });
  if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
  return res.data;
}

function reverseCallsFor(action, id, itemBefore) {
  switch (action) {
    case 'fix-report': return [{ action: 'reopen-report', id }];
    case 'reopen-report': return [{ action: 'fix-report', id }];
    case 'approve-suggestion': return [{ action: 'reopen-suggestion', id }];
    case 'reopen-suggestion': return [{ action: 'approve-suggestion', id }];
    case 'delete-suggestion': return [{ action: 'restore-suggestion', id }];
    case 'set-reply':
      return itemBefore?.reply
        ? [{ action: 'set-reply', id, textEn: itemBefore.reply.textEn || '', textAr: itemBefore.reply.textAr || '' }]
        : [{ action: 'clear-reply', id }];
    case 'clear-reply':
      return itemBefore?.reply
        ? [{ action: 'set-reply', id, textEn: itemBefore.reply.textEn || '', textAr: itemBefore.reply.textAr || '' }]
        : [];
    default: return [];
  }
}

function showUndoToast(message, reverseCalls) {
  const toast = $('#admin-undo-toast');
  const msg = $('#admin-undo-message');
  const btn = $('#admin-undo-btn');
  clearTimeout(undoTimer);
  undoPayload = Array.isArray(reverseCalls) && reverseCalls.length ? reverseCalls : null;
  if (!toast || !msg) return;
  msg.textContent = message;
  if (btn) btn.hidden = !undoPayload;
  toast.hidden = false;
  undoTimer = setTimeout(() => { toast.hidden = true; undoPayload = null; }, 30_000);
}

async function runUndo() {
  const calls = undoPayload;
  if (!calls?.length) return;
  const toast = $('#admin-undo-toast');
  const msg = $('#admin-undo-message');
  const btn = $('#admin-undo-btn');
  if (btn) btn.disabled = true;
  try {
    for (const call of calls) await callFeedbackAction(call.action, call.id, call);
    undoPayload = null;
    showAppError('');
    await loadAll(false).catch(() => showAppError(t('loadFailed')));
    if (toast && msg) {
      msg.textContent = t('undoDone');
      if (btn) btn.hidden = true;
      toast.hidden = false;
      clearTimeout(undoTimer);
      undoTimer = setTimeout(() => { toast.hidden = true; }, 4000);
    }
  } catch (error) {
    if (error?.status !== 401) showAppError(t('actionFailed', { error: errorText(error?.message) }));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function feedbackAction(action, id, confirmText) {
  return async () => {
    const itemBefore = findFeedbackItem(id);
    const ok = await runAction(() => callFeedbackAction(action, id), confirmText);
    if (ok) showUndoToast(t('done'), reverseCallsFor(action, id, itemBefore));
  };
}

function ownerBadgeSpans() {
  const wrap = make('span', 'admin-owner-badges');
  wrap.append(
    make('span', 'owner-badge owner-badge--admin', t('ownerBadgeAdmin')),
    make('span', 'owner-badge owner-badge--developer', t('ownerBadgeDeveloper'))
  );
  return wrap;
}

function renderIdentity() {
  const wrap = $('#admin-identity-badges');
  if (!wrap) return;
  wrap.replaceChildren(ownerBadgeSpans());
}

function replyView(item) {
  const reply = item.reply;
  const block = make('div', 'admin-reply');
  const head = make('div', 'admin-reply-head');
  head.append(make('span', 'admin-reply-author', reply.author || 'mouad'));
  head.append(ownerBadgeSpans());
  if (reply.updatedAt) head.append(make('span', 'row-meta', fmtDateTime(reply.updatedAt)));
  block.append(head);
  for (const [langLabel, text] of [['EN', reply.textEn], ['عر', reply.textAr]]) {
    if (!text) continue;
    const row = make('div', 'admin-reply-line');
    row.append(pill(langLabel));
    const body = make('span', 'admin-reply-text', text);
    body.dir = 'auto';
    row.append(body);
    block.append(row);
  }
  return block;
}

function replyForm(item) {
  const draft = replyDrafts[item.id] || null;
  const form = make('div', 'admin-reply-form');
  const field = (labelText, value, placeholder) => {
    const wrap = make('label', 'admin-field');
    wrap.append(make('span', null, labelText));
    const input = make('textarea', 'admin-input admin-reply-input');
    input.rows = 3;
    input.maxLength = 2000;
    input.dir = 'auto';
    input.placeholder = placeholder;
    input.value = value || '';
    wrap.append(input);
    form.append(wrap);
    return input;
  };
  const enInput = field(t('replyEnLabel'), draft ? draft.textEn : item.reply?.textEn, t('replyEnPh'));
  const arInput = field(t('replyArLabel'), draft ? draft.textAr : item.reply?.textAr, t('replyArPh'));
  const rememberDraft = () => { replyDrafts[item.id] = { textEn: enInput.value, textAr: arInput.value }; };
  enInput.addEventListener('input', rememberDraft);
  arInput.addEventListener('input', rememberDraft);
  const forgetDraft = () => {
    delete replyDrafts[item.id];
    if (openReplyId === item.id) openReplyId = null;
  };
  const error = make('p', 'admin-error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  form.append(error);

  const save = async () => {
    const textEn = enInput.value.trim();
    const textAr = arInput.value.trim();
    if (!textEn && !textAr) {
      error.textContent = t('replyEmpty');
      error.hidden = false;
      return;
    }
    error.hidden = true;
    const itemBefore = findFeedbackItem(item.id);
    try {
      await callFeedbackAction('set-reply', item.id, { textEn, textAr });
    } catch (err) {
      if (err?.status !== 401) showAppError(t('actionFailed', { error: errorText(err?.message) }));
      return;
    }
    forgetDraft();
    showUndoToast(t('replySaved'), reverseCallsFor('set-reply', item.id, itemBefore));
    await loadAll(false).catch(() => showAppError(t('loadFailed')));
  };

  const actions = make('div', 'row-actions admin-reply-actions');
  const saveBtn = actionButton(t('replySave'), save, 'btn btn-primary btn-sm');
  actions.append(saveBtn);
  if (item.reply) {
    const clearBtn = actionButton(t('replyClear'), async () => {
      const itemBefore = findFeedbackItem(item.id);
      try {
        await callFeedbackAction('clear-reply', item.id);
      } catch (err) {
        if (err?.status !== 401) showAppError(t('actionFailed', { error: errorText(err?.message) }));
        return;
      }
      forgetDraft();
      showUndoToast(t('done'), reverseCallsFor('clear-reply', item.id, itemBefore));
      await loadAll(false).catch(() => showAppError(t('loadFailed')));
    }, 'btn btn-quiet btn-sm admin-danger-btn');
    actions.append(clearBtn);
  }
  const cancelBtn = actionButton(t('cancel'), async () => {
    forgetDraft();
    form.hidden = true;
    const toggle = form.closest('article')?.querySelector('button[aria-expanded="true"]');
    toggle?.setAttribute('aria-expanded', 'false');
  }, 'btn btn-quiet btn-sm');
  actions.append(cancelBtn);
  form.append(actions);
  form.hidden = true;
  return form;
}

function renderBulkBar() {
  const bar = $('#feedback-bulk');
  if (!bar) return;
  const count = selectedFeedback.size;
  bar.hidden = count === 0;
  const countEl = $('#feedback-bulk-count');
  if (countEl) countEl.textContent = t('selectedCount', { count });
  const primary = $('#feedback-bulk-primary');
  const del = $('#feedback-bulk-delete');
  const isReports = feedbackTab === 'reports';
  if (primary) {
    primary.textContent = isReports ? t('bulkFixSelected') : t('bulkApproveSelected');
    primary.hidden = count === 0;
  }
  if (del) {
    del.textContent = t('bulkDeleteSelected');
    del.hidden = isReports || count === 0;
  }
}

async function runBulkFeedback(kind) {
  const ids = [...selectedFeedback];
  if (!ids.length) return;
  const isReports = feedbackTab === 'reports';
  const action = kind === 'primary'
    ? (isReports ? 'fix-report' : 'approve-suggestion')
    : 'delete-suggestion';
  const reverseAction = kind === 'primary'
    ? (isReports ? 'reopen-report' : 'reopen-suggestion')
    : 'restore-suggestion';
  const ok = await runAction(async () => {
    for (const id of ids) await callFeedbackAction(action, id);
  });
  if (!ok) return;
  selectedFeedback.clear();
  showUndoToast(t('done'), ids.map((id) => ({ action: reverseAction, id })));
  renderFeedback();
}

function renderFeedback() {
  const list = $('#feedback-list');
  if (!list) return;
  const data = overview.feedback || {};
  const isReports = feedbackTab === 'reports';
  const all = isReports ? (data.reports || []) : (data.suggestions || []);

  const countsEl = $('#feedback-counts');
  if (countsEl) {
    countsEl.textContent = t('countsLine', {
      total: all.length,
      open: all.filter((item) => item.status === 'open').length,
      replies: all.filter((item) => item.reply).length
    });
  }

  const items = all
    .filter((item) => matchesQuery([item.title, item.details, item.author, item.code, item.status], searchValues.feedback))
    .filter((item) => feedbackStatusFilter === 'all' || item.status === feedbackStatusFilter)
    .filter((item) => {
      if (feedbackReplyFilter === 'with-reply') return Boolean(item.reply);
      if (feedbackReplyFilter === 'no-reply') return !item.reply;
      return true;
    });

  if (!items.length) {
    list.replaceChildren(make('p', 'empty-note', t(isReports ? 'noReports' : 'noSuggestions')));
    renderBulkBar();
    return;
  }
  const cards = items.map((item) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');

    const check = make('input', 'admin-feedback-check');
    check.type = 'checkbox';
    check.checked = selectedFeedback.has(item.id);
    check.setAttribute('aria-label', `${t('selectItem')}: ${item.title || item.id || ''}`);
    check.addEventListener('change', () => {
      if (check.checked) selectedFeedback.add(item.id);
      else selectedFeedback.delete(item.id);
      renderBulkBar();
    });
    head.append(check);

    head.append(make('span', 'row-title', item.title || item.id || ''));
    if (item.status) head.append(statusPill(item.status));
    if (item.checked) head.append(pill(t('checked'), 'is-ok'));
    if (item.reply) head.append(pill(t('replyToggle'), 'is-ok'));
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

    if (item.reply) card.append(replyView(item));

    const form = replyForm(item);
    if (openReplyId === item.id) form.hidden = false;
    card.append(form);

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
    if (!isReports) {
      actions.append(actionButton(t('deleteSuggestion'), feedbackAction('delete-suggestion', item.id, t('confirmDeleteSuggestion')), 'btn btn-quiet btn-sm admin-danger-btn'));
    }
    const replyBtn = make('button', 'btn btn-quiet btn-sm', t('replyToggle'));
    replyBtn.type = 'button';
    replyBtn.setAttribute('aria-expanded', String(!form.hidden));
    replyBtn.addEventListener('click', () => {
      form.hidden = !form.hidden;
      replyBtn.setAttribute('aria-expanded', String(!form.hidden));
      if (!form.hidden) {
        openReplyId = item.id;
        form.querySelector('textarea')?.focus({ preventScroll: true });
      } else {
        if (openReplyId === item.id) openReplyId = null;
        delete replyDrafts[item.id];
      }
    });
    actions.append(replyBtn);
    if (actions.children.length) card.append(actions);
    return card;
  });
  list.replaceChildren(...cards);
  renderBulkBar();
}

function renderAudit() {
  const list = $('#audit-list');
  if (!list) return;
  const entries = (Array.isArray(overview.audit) ? overview.audit : [])
    .filter((entry) => matchesQuery([entry.type, entry.detail, entry.actor], searchValues.audit));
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

/* ---------- v15.16: instant health alerts (state-diffed each poll) ---------- */

function renderHealthAlerts() {
  const box = $('#health-alerts');
  if (!box) return;
  const now = Date.now();
  for (const [key, alert] of [...activeAlerts.entries()]) {
    if (alert.kind === 'alertSiteBack' && now - alert.at > 120_000) activeAlerts.delete(key);
  }
  const current = new Map();
  for (const site of sites) {
    const id = String(site.id || site.url || '');
    current.set(id, site);
    const name = site.name || site.id || site.url || '';
    const wasOnline = prevSiteState ? prevSiteState.get(id) : undefined;
    if (!site.online) {
      activeAlerts.set(`down:${id}`, { kind: 'alertSiteDown', vars: { name }, level: 'danger', at: now });
    } else {
      activeAlerts.delete(`down:${id}`);
      if (wasOnline === false) {
        activeAlerts.set(`back:${id}`, { kind: 'alertSiteBack', vars: { name }, level: 'ok', at: now });
      }
      const latency = Number(site.latencyMs);
      if (Number.isFinite(latency) && latency > 4000) {
        activeAlerts.set(`slow:${id}`, { kind: 'alertSlowSite', vars: { name, ms: Math.round(latency) }, level: 'warn', at: now });
      } else {
        activeAlerts.delete(`slow:${id}`);
      }
    }
  }
  for (const key of [...activeAlerts.keys()]) {
    const id = key.slice(key.indexOf(':') + 1);
    if (!current.has(id)) activeAlerts.delete(key);
  }
  prevSiteState = new Map(sites.map((s) => [String(s.id || s.url || ''), Boolean(s.online)]));
  if (!activeAlerts.size) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const rows = [make('strong', 'admin-alerts-title', t('alertTitle'))];
  for (const alert of activeAlerts.values()) {
    rows.push(make('p', `admin-alert is-${alert.level}`, t(alert.kind, alert.vars)));
  }
  box.replaceChildren(...rows);
}

/* ---------- v15.16: site tabs shared by accounts + files ---------- */

function buildSiteTabs(wrap, selected, onSelect) {
  if (!wrap) return;
  const options = [];
  const self = sites.find((s) => s.id === 'current');
  options.push({ id: 'current', name: self?.name || 'This deployment' });
  for (const site of sites) {
    if (site.id && site.id !== 'current') options.push({ id: site.id, name: site.name || site.id });
  }
  const buttons = options.map((opt) => {
    const btn = make('button', `admin-tab${opt.id === selected ? ' is-active' : ''}`, opt.name);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(opt.id === selected));
    btn.addEventListener('click', () => onSelect(opt.id));
    return btn;
  });
  wrap.replaceChildren(...buttons);
}

function renderSiteTabs() {
  buildSiteTabs($('#accounts-sites'), accountsSite, (id) => {
    accountsSite = id;
    renderSiteTabs();
    loadAccounts().catch(() => { /* section error shown inside */ });
  });
  buildSiteTabs($('#files-sites'), filesSite, (id) => {
    filesSite = id;
    renderSiteTabs();
    loadFiles().catch(() => { /* section error shown inside */ });
  });
}

function setSectionError(selector, codeOrMessage, fallbackKey) {
  const box = $(selector);
  if (!box) return;
  if (!codeOrMessage) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.textContent = codeOrMessage && !String(codeOrMessage).includes(' ')
    ? errorText(codeOrMessage)
    : (codeOrMessage || t(fallbackKey));
  box.hidden = false;
}

/* ---------- v15.16: stats + SVG charts (DOM-built, text-only) ---------- */

async function loadStats() {
  const res = await api('/stats');
  if (!res.ok || !res.data?.ok) return;
  statsData = res.data;
  renderStats();
}

function buildChart(wrap, values) {
  if (!wrap) return;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 280 96');
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('role', 'img');
  const max = Math.max(1, ...values.map((v) => Number(v) || 0));
  const baseline = document.createElementNS(NS, 'line');
  baseline.setAttribute('x1', '0'); baseline.setAttribute('y1', '90');
  baseline.setAttribute('x2', '280'); baseline.setAttribute('y2', '90');
  baseline.setAttribute('class', 'chart-axis');
  svg.append(baseline);
  values.forEach((raw, i) => {
    const value = Math.max(0, Number(raw) || 0);
    const height = Math.max(value ? 2 : 0, Math.round((value / max) * 82));
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', String(i * 20 + 2));
    rect.setAttribute('y', String(90 - height));
    rect.setAttribute('width', '16');
    rect.setAttribute('height', String(height));
    rect.setAttribute('class', 'chart-bar');
    const title = document.createElementNS(NS, 'title');
    title.textContent = String(value);
    rect.append(title);
    svg.append(rect);
  });
  wrap.replaceChildren(svg);
}

function renderStats() {
  const wrapTotals = $('#stats-totals');
  const updated = $('#stats-updated');
  if (updated) updated.textContent = statsData ? t('updatedAt', { time: fmtDateTime(statsData.generatedAt) }) : '';
  if (!statsData) return;
  const series = Array.isArray(statsData.series) ? statsData.series : [];
  buildChart($('#chart-accounts'), series.map((r) => r.accounts));
  buildChart($('#chart-audit'), series.map((r) => r.audit));
  if (wrapTotals) {
    const totals = statsData.totals || {};
    wrapTotals.textContent = t('totalsLine', {
      accounts: totals.accounts ?? '—',
      disabled: totals.disabled ?? '—',
      verified: totals.verified ?? '—',
      devices: totals.devices ?? '—',
      files: totals.filesCount ?? '—',
      bytes: fmtBytes(totals.filesBytes || 0)
    });
  }
}

/* ---------- v15.16: typed-action dialog ---------- */

let dialogState = null;

function openActionDialog({ title, message, label, inputType = 'text', confirmLabel }) {
  return new Promise((resolve) => {
    const dlg = $('#action-dialog');
    const input = $('#action-dialog-input');
    const errBox = $('#action-dialog-error');
    if (!dlg || !input) { resolve(null); return; }
    $('#action-dialog-title').textContent = title || '';
    $('#action-dialog-message').textContent = message || '';
    $('#action-dialog-label').textContent = label || '';
    $('#action-dialog-confirm').textContent = confirmLabel || '';
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
    input.value = '';
    input.type = inputType;
    input.setAttribute('dir', inputType === 'password' ? 'ltr' : 'auto');
    dialogState = { resolve, input, errBox };
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    window.setTimeout(() => input.focus({ preventScroll: true }), 30);
  });
}

function closeActionDialog(result) {
  const dlg = $('#action-dialog');
  if (dlg && typeof dlg.close === 'function' && dlg.open) dlg.close();
  else dlg?.removeAttribute?.('open');
  const pending = dialogState;
  dialogState = null;
  pending?.resolve?.(result);
}

function bindActionDialog() {
  $('#action-dialog-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const state = dialogState;
    if (!state) return;
    closeActionDialog(state.input.value);
  });
  $('#action-dialog-cancel')?.addEventListener('click', () => closeActionDialog(null));
}

/* ---------- v15.16: accounts & devices ---------- */

async function loadAccounts() {
  const res = await api(`/accounts?site=${encodeURIComponent(accountsSite)}&q=${encodeURIComponent(searchValues.accounts)}`);
  if (!res.ok || !res.data?.ok) {
    accountsData = null;
    setSectionError('#accounts-error', res.data?.error || '', 'accountsLoadFailed');
    renderAccounts();
    return;
  }
  accountsData = res.data;
  setSectionError('#accounts-error', '', '');
  renderAccounts();
}

async function postAccountAction(action, body = {}) {
  const res = await api('/accounts/action', {
    method: 'POST',
    body: { site: accountsSite, action, ...body }
  });
  if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
  return res.data;
}

function deviceRow(device, { removable = true } = {}) {
  const row = make('div', 'row-head');
  const label = device.label || device.deviceId || '';
  row.append(make('span', 'row-title', label));
  if (device.guest) row.append(pill(t('guestWord')));
  if (device.revoked) row.append(pill(t('revokedPill'), 'is-danger'));
  if (device.lastSeenAt) row.append(make('span', 'row-meta', t('lastSeen', { time: fmtDateTime(device.lastSeenAt) })));
  if (removable && !device.revoked && device.deviceId) {
    const actions = make('div', 'row-actions');
    actions.append(actionButton(t('revokeDevice'), async () => {
      await runAction(async () => {
        await postAccountAction('revoke-device', { deviceId: device.deviceId });
      }, t('confirmRevokeDevice', { device: label || device.deviceId }));
    }));
    row.append(actions);
  }
  return row;
}

function renderAccounts() {
  const list = $('#accounts-list');
  const count = $('#accounts-count');
  if (!list) return;
  const all = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
  const accounts = all.filter((a) => matchesQuery([a.email, a.id], searchValues.accounts));
  if (count) count.textContent = accountsData ? String(all.length) : '';
  if (!accountsData) {
    list.replaceChildren(make('p', 'empty-note', t('accountsLoadFailed')));
    return;
  }
  if (!accounts.length) {
    list.replaceChildren(make('p', 'empty-note', t('noAccounts')));
  } else {
    const cards = accounts.map((account) => {
      const card = make('article', 'row-card');
      const head = make('div', 'row-head');
      const email = make('span', 'row-title row-code', account.email || account.id || '');
      head.append(email);
      if (account.disabled) head.append(pill(t('disabledPill'), 'is-danger'));
      head.append(pill(account.emailVerified ? t('verifiedPill') : t('unverifiedPill'), account.emailVerified ? 'is-ok' : ''));
      card.append(head);

      const meta = make('div', 'row-meta');
      const parts = [
        `${account.deviceCount ?? 0} ${t('devicesWord')}`,
        `${account.activeSessions ?? 0} ${t('sessionsWord')}`,
        account.external || ''
      ].filter(Boolean);
      if (account.createdAt) parts.push(t('created', { time: fmtDateTime(account.createdAt) }));
      if (account.lastSeenAt) parts.push(t('lastSeen', { time: fmtDateTime(account.lastSeenAt) }));
      if (account.keyEpoch) parts.push(`${t('keyEpoch')}: ${account.keyEpoch}`);
      meta.textContent = parts.join(' · ');
      card.append(meta);

      const devices = Array.isArray(account.devices) ? account.devices : [];
      for (const device of devices.slice(0, 8)) card.append(deviceRow(device));

      const actions = make('div', 'row-actions');
      actions.append(actionButton(account.disabled ? t('enableAccount') : t('disableAccount'), async () => {
        await runAction(async () => {
          await postAccountAction(account.disabled ? 'enable' : 'disable', { id: account.id });
        }, t(account.disabled ? 'confirmEnable' : 'confirmDisable', { email: account.email }));
      }, account.disabled ? 'btn btn-primary btn-sm' : 'btn btn-quiet btn-sm'));
      actions.append(actionButton(t('revokeSessions'), async () => {
        await runAction(async () => {
          await postAccountAction('revoke-sessions', { id: account.id });
        }, t('confirmRevokeSessions', { email: account.email }));
      }));
      actions.append(actionButton(account.emailVerified ? t('unverifyEmail') : t('verifyEmail'), async () => {
        await runAction(async () => {
          await postAccountAction(account.emailVerified ? 'unverify' : 'verify', { id: account.id });
        }, t(account.emailVerified ? 'confirmUnverify' : 'confirmVerify', { email: account.email }));
      }));
      actions.append(actionButton(t('changeEmail'), async () => {
        const value = await openActionDialog({
          title: t('changeEmail'),
          message: account.email || '',
          label: t('newEmailLabel'),
          inputType: 'email',
          confirmLabel: t('changeEmail')
        });
        if (value === null || value === undefined) return;
        if (!/^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(String(value).trim())) {
          showAppError(t('actionFailed', { error: t('emailInvalid') }));
          return;
        }
        await runAction(async () => {
          await postAccountAction('change-email', { id: account.id, email: String(value).trim() });
        });
      }));
      actions.append(actionButton(t('resetPassword'), async () => {
        const value = await openActionDialog({
          title: t('resetPassword'),
          message: account.email || '',
          label: t('newPasswordLabel'),
          inputType: 'password',
          confirmLabel: t('resetPassword')
        });
        if (value === null || value === undefined) return;
        if (String(value).length < 8) {
          showAppError(t('actionFailed', { error: t('passwordTooShort') }));
          return;
        }
        await runAction(async () => {
          await postAccountAction('reset-password', { id: account.id, password: String(value) });
        });
      }));
      const deleteBtn = actionButton(t('deleteAccount'), async () => {
        const value = await openActionDialog({
          title: t('deleteAccount'),
          message: t('deleteAccountWarn', { email: account.email || '' }),
          label: t('confirmEmailLabel'),
          inputType: 'text',
          confirmLabel: t('deleteAccount')
        });
        if (value === null || value === undefined) return;
        if (String(value).trim().toLowerCase() !== String(account.email || '').toLowerCase()) {
          showAppError(t('actionFailed', { error: t('emailMismatch') }));
          return;
        }
        await runAction(async () => {
          await postAccountAction('delete', { id: account.id, confirmEmail: String(value).trim() });
        });
      }, 'btn btn-quiet btn-sm admin-danger-btn');
      actions.append(deleteBtn);
      card.append(actions);
      return card;
    });
    list.replaceChildren(...cards);
  }
  renderGuestDevices();
}

function renderGuestDevices() {
  const wrap = $('#guest-devices-list');
  if (!wrap) return;
  const guests = Array.isArray(accountsData?.guestDevices) ? accountsData.guestDevices : [];
  if (!guests.length) {
    wrap.replaceChildren(make('p', 'empty-note', t('noGuestDevices')));
    return;
  }
  wrap.replaceChildren(...guests.slice(0, 40).map((device) => {
    const card = make('article', 'row-card');
    card.append(deviceRow(device));
    return card;
  }));
}

/* ---------- v15.16: files ---------- */

async function loadFiles() {
  const res = await api(`/files?site=${encodeURIComponent(filesSite)}`);
  if (!res.ok || !res.data?.ok) {
    filesData = null;
    setSectionError('#files-error', res.data?.error || '', 'filesLoadFailed');
    renderFiles();
    return;
  }
  filesData = res.data;
  setSectionError('#files-error', '', '');
  renderFiles();
}

function ownerLabel(ownerType) {
  if (ownerType === 'server') return t('typeServer');
  if (ownerType === 'profile') return t('typeProfile');
  return t('typeRoom');
}

function renderFiles() {
  const usageWrap = $('#files-usage');
  const list = $('#files-list');
  const total = $('#files-total');
  if (!usageWrap || !list) return;
  if (total) {
    total.textContent = filesData
      ? t('totalStorage', { bytes: fmtBytes(filesData.totalBytes || 0), count: filesData.listedFiles ?? 0 })
      : '';
  }
  if (!filesData) {
    usageWrap.replaceChildren(make('p', 'empty-note', t('filesLoadFailed')));
    list.replaceChildren();
    return;
  }
  const usage = Array.isArray(filesData.usage) ? filesData.usage : [];
  if (!usage.length) {
    usageWrap.replaceChildren(make('p', 'empty-note', t('noUsage')));
  } else {
    const rows = usage.slice(0, 40).map((row) => {
      const card = make('article', 'row-card');
      const head = make('div', 'row-head');
      head.append(pill(ownerLabel(row.ownerType)));
      head.append(make('span', 'row-code', row.ownerId || ''));
      if (row.remote) head.append(pill(t('remoteStorage')));
      const meta = make('div', 'row-meta', `${fmtBytes(row.bytes || 0)}${row.fileCount ? ` · ${row.fileCount}` : ''}`);
      card.append(head, meta);
      return card;
    });
    usageWrap.replaceChildren(...rows);
  }

  const typeFilter = String($('#files-type')?.value || '');
  const files = (Array.isArray(filesData.files) ? filesData.files : [])
    .filter((f) => !typeFilter || f.ownerType === typeFilter)
    .filter((f) => matchesQuery([f.name, f.path, f.ownerId, f.channelId], searchValues.files));
  if (!files.length) {
    list.replaceChildren(make('p', 'empty-note', t('noFiles')));
    return;
  }
  const cards = files.slice(0, 120).map((file) => {
    const card = make('article', 'row-card');
    const head = make('div', 'row-head');
    head.append(make('span', 'row-title row-code', file.name || file.path || ''));
    head.append(pill(ownerLabel(file.ownerType)));
    card.append(head);
    const meta = make('div', 'row-meta');
    const parts = [file.path || '', fmtBytes(file.size || 0)];
    if (file.channelId) parts.push(file.channelId);
    if (file.modifiedAt) parts.push(fmtDateTime(file.modifiedAt));
    meta.textContent = parts.filter(Boolean).join(' · ');
    card.append(meta);
    const actions = make('div', 'row-actions');
    actions.append(actionButton(t('deleteFile'), async () => {
      await runAction(async () => {
        const res = await api('/files/delete', {
          method: 'POST',
          body: { site: filesSite, path: file.path }
        });
        if (!res.ok) throw new Error(res.data?.error || t('unknownError'));
      }, t('confirmDeleteFile', { path: file.path || file.name || '', size: fmtBytes(file.size || 0) }));
    }, 'btn btn-quiet btn-sm admin-danger-btn'));
    card.append(actions);
    return card;
  });
  list.replaceChildren(...cards);
}

function bindTabs() {
  const tabReports = $('#tab-reports');
  const tabSuggestions = $('#tab-suggestions');
  const activate = (next) => {
    feedbackTab = next;
    selectedFeedback.clear();
    openReplyId = null;
    for (const id of Object.keys(replyDrafts)) delete replyDrafts[id];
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

function bindSearches() {
  const debouncedAccounts = () => {
    clearTimeout(debounceTimers.accounts);
    debounceTimers.accounts = setTimeout(() => loadAccounts().catch(() => { /* shown inline */ }), 350);
  };
  const bindings = [
    ['#rooms-search', 'rooms', () => renderRooms()],
    ['#servers-search', 'servers', () => renderServers()],
    ['#feedback-search', 'feedback', () => renderFeedback()],
    ['#audit-search', 'audit', () => renderAudit()],
    ['#accounts-search', 'accounts', debouncedAccounts],
    ['#files-search', 'files', () => renderFiles()]
  ];
  for (const [selector, key, onInput] of bindings) {
    const input = $(selector);
    if (!input) continue;
    input.addEventListener('input', () => {
      searchValues[key] = input.value;
      onInput();
    });
  }
  $('#files-type')?.addEventListener('change', () => renderFiles());
  bindActionDialog();
}

function bindFeedbackTools() {
  $('#feedback-status-filter')?.addEventListener('change', (event) => {
    feedbackStatusFilter = event.target.value || 'all';
    renderFeedback();
  });
  $('#feedback-reply-filter')?.addEventListener('change', (event) => {
    feedbackReplyFilter = event.target.value || 'all';
    renderFeedback();
  });
  $('#feedback-bulk-primary')?.addEventListener('click', () => runBulkFeedback('primary'));
  $('#feedback-bulk-delete')?.addEventListener('click', () => runBulkFeedback('delete'));
  $('#feedback-bulk-clear')?.addEventListener('click', () => {
    selectedFeedback.clear();
    renderFeedback();
  });
  $('#admin-undo-btn')?.addEventListener('click', () => runUndo());
  $('#admin-undo-dismiss')?.addEventListener('click', () => {
    const toast = $('#admin-undo-toast');
    if (toast) toast.hidden = true;
    undoPayload = null;
    clearTimeout(undoTimer);
  });
}

function bindQuicknav() {
  const nav = $('#admin-quicknav');
  if (!nav) return;
  nav.setAttribute('aria-label', t('quicknavLabel'));
  nav.addEventListener('click', (event) => {
    const link = event.target?.closest?.('[data-quicknav]');
    if (!link) return;
    const target = document.getElementById(link.dataset.quicknav);
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    try { window.history.replaceState(null, '', `#${target.id}`); } catch { /* ignore */ }
  });
  const links = [...nav.querySelectorAll('[data-quicknav]')];
  const setActive = (id) => {
    for (const link of links) link.classList.toggle('is-active', link.dataset.quicknav === id);
  };
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) setActive(entry.target.id);
      }
    }, { rootMargin: '-40% 0px -55% 0px' });
    for (const link of links) {
      const section = document.getElementById(link.dataset.quicknav);
      if (section) observer.observe(section);
    }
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
  bindSearches();
  bindFeedbackTools();
  bindQuicknav();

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



