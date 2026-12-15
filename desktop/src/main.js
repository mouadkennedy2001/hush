/**
 * Hush desktop shell start page.
 *
 * The native window loads this tiny local page first. It:
 * 1. asks Rust for a pending deep link (hush://r/CODE, server invites…),
 * 2. picks a Hush server: the two official deployments are tried in order
 *    (Render first, Vercel second) with a real HTTP health probe, so a
 *    rate-limited (429) or still-booting (503) host automatically fails
 *    over to the other one; a locally running server is the last resort,
 *    and a custom server address typed by the user always wins,
 * 3. navigates the webview into the real Hush web app at that server —
 *    the same app, inside a feather-light native window (no Electron).
 *
 * If nothing is reachable it shows a friendly setup form in the
 * visitor's browser language (Arabic when the browser/OS is Arabic).
 */
(function () {
  var SERVER_KEY = 'hush:desktop-server';
  // Official Hush deployments, in failover order. The Rust probe_http
  // command performs a real GET /api/health, so rate limits and slow
  // cold starts are detected, not just dead hosts.
  var OFFICIAL_SERVERS = [
    'https://hush-u0w6.onrender.com',
    'https://hush-five-chi.vercel.app'
  ];
  var LOCAL_SERVER = 'http://localhost:3000';
  var isAr = String(navigator.language || 'en').toLowerCase().indexOf('ar') === 0;
  document.documentElement.lang = isAr ? 'ar' : 'en';
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';

  var STR = isAr
    ? {
        title: 'جارٍ فتح Hush…',
        connecting: 'جارٍ الاتصال بالخادم…',
        switching: 'الخادم الرسمي الأول مشغول أو بطيء — نبدّل إلى الخادم الرسمي الثاني…',
        notFound: 'تعذّر الوصول إلى أي خادم Hush. شغّل خادم Hush على هذا الجهاز أو أدخل عنوان خادم تثق به:',
        label: 'عنوان خادم Hush الخاص بك',
        submit: 'اتصال',
        hint: 'افتراضيًا يتصل التطبيق تلقائيًا بخوادم Hush الرسمية ويبدّل بينها عند الانشغال. يمكنك أيضًا تشغيل Hush محليًا بـ npm start.',
        pendingLink: 'وصل رابط دعوة — سنفتحه فور ضبط الخادم.',
        checkUpdates: 'التحقق من التحديثات',
        updateNow: 'حدّث الآن',
        checking: 'جارٍ التحقق من أحدث إصدار…',
        upToDate: 'أنت على أحدث إصدار.',
        updateFound: 'يوجد إصدار أحدث — اضغط «حدّث الآن» لتثبيته.',
        downloading: 'جارٍ تنزيل التحديث…',
        installing: 'جارٍ التثبيت… سيُعاد تشغيل Hush.',
        updateFailed: 'تعذّر التحديث التلقائي. افتح صفحة الإصدارات للتنزيل اليدوي.',
        autostart: 'تشغيل Hush مع تشغيل الجهاز',
        releasesPage: 'https://github.com/mouadkennedy2001/hush/releases/latest'
      }
    : {
        title: 'Opening Hush…',
        connecting: 'Connecting to your server…',
        switching: 'The first official server is busy — switching to the other official server…',
        notFound: 'Could not reach any Hush server. Start Hush on this computer or enter the address of a server you trust:',
        label: 'Your Hush server address',
        submit: 'Connect',
        hint: 'By default the app auto-connects to the official Hush servers and switches between them when one is busy. You can also run Hush locally with npm start.',
        pendingLink: 'An invite link arrived — it will open as soon as the server is set.',
        checkUpdates: 'Check for updates',
        updateNow: 'Update now',
        checking: 'Checking for the latest version…',
        upToDate: 'You are on the latest version.',
        updateFound: 'A newer version is available — tap "Update now" to install it.',
        downloading: 'Downloading the update…',
        installing: 'Installing… Hush will restart.',
        updateFailed: 'Automatic update failed. Opening the releases page for a manual download.',
        autostart: 'Start Hush with your computer',
        releasesPage: 'https://github.com/mouadkennedy2001/hush/releases/latest'
      };

  var titleEl = document.getElementById('title');
  var statusEl = document.getElementById('status');
  var form = document.getElementById('server-form');
  var input = document.getElementById('server-input');
  var linkHint = document.getElementById('link-hint');
  titleEl.textContent = STR.title;
  document.getElementById('server-label').textContent = STR.label;
  document.getElementById('server-submit').textContent = STR.submit;
  document.getElementById('hint').textContent = STR.hint;
  var updateCheckBtn = document.getElementById('update-check-btn');
  var updateNowBtn = document.getElementById('update-now-btn');
  var updateStatusEl = document.getElementById('update-status');
  var autostartToggle = document.getElementById('autostart-toggle');
  if (updateCheckBtn) updateCheckBtn.textContent = STR.checkUpdates;
  if (updateNowBtn) updateNowBtn.textContent = STR.updateNow;
  var autostartLabel = document.getElementById('autostart-label');
  if (autostartLabel) autostartLabel.textContent = STR.autostart;

  var tauri = window.__TAURI__ || null;
  var pendingPath = '';

  function savedServer() {
    try {
      var saved = localStorage.getItem(SERVER_KEY);
      if (saved) return saved.replace(/\/+$/, '');
    } catch (e) { /* storage unavailable */ }
    return '';
  }

  // Ordered server candidates. A custom address saved by the user is used
  // alone; otherwise the official pair (with automatic failover) is tried
  // first and a local server last.
  function candidateServers() {
    var saved = savedServer();
    if (saved && OFFICIAL_SERVERS.indexOf(saved) === -1 && saved !== LOCAL_SERVER) {
      return [saved];
    }
    return OFFICIAL_SERVERS.concat([LOCAL_SERVER]);
  }

  function normalizeServer(value) {
    var raw = String(value || '').trim();
    if (!raw) return '';
    if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
    try { return new URL(raw).origin; } catch (e) { return ''; }
  }

  function probe(server) {
    // Preferred: Rust probe_http performs a real GET /api/health and only
    // accepts 2xx, so a rate-limited (429) or booting (503) deployment is
    // reported unreachable and the next candidate takes over. The plain
    // TCP probe remains as a fallback if the HTTP probe itself errors.
    if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
      return tauri.core.invoke('probe_http', { url: server })
        .then(function (ok) { return Boolean(ok); })
        .catch(function () {
          return tauri.core.invoke('probe_server', { url: server })
            .then(function (ok) { return Boolean(ok); })
            .catch(function () { return false; });
        });
    }
    // Outside Tauri (plain browser preview): an opaque no-cors fetch can
    // only tell reachability, never the status code.
    return fetch(server + '/api/health', { mode: 'no-cors', cache: 'no-store' })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  function oneShot(promise, ms) {
    return Promise.race([
      promise,
      new Promise(function (resolve) { setTimeout(function () { resolve(false); }, ms); })
    ]);
  }

  // Mark the URL so the web app knows it is already inside the desktop
  // app (suppresses the "open in app?" suggestion there). The app removes
  // the parameter from the address bar right after boot.
  function targetUrl(server, path) {
    var p = path || '/';
    if (p.indexOf('desktop=1') === -1) {
      var hash = '';
      var hashIndex = p.indexOf('#');
      if (hashIndex >= 0) { hash = p.slice(hashIndex); p = p.slice(0, hashIndex); }
      p += (p.indexOf('?') >= 0 ? '&' : '?') + 'desktop=1' + hash;
    }
    return server + p;
  }

  function showSetupForm(candidates) {
    statusEl.textContent = STR.notFound;
    form.hidden = false;
    if (!input.value && candidates.length) input.value = candidates[0];
    if (pendingPath) {
      linkHint.hidden = false;
      linkHint.textContent = STR.pendingLink;
    }
  }

  // v15.24 review: boot, form submit and deep-link events can all call
  // navigate() — overlapping runs probed the same list twice and raced
  // location.assign. One run at a time.
  var navigating = false;
  async function navigate() {
    if (navigating) return;
    navigating = true;
    try {
      var candidates = candidateServers();
      input.value = savedServer() || candidates[0] || OFFICIAL_SERVERS[0];
      statusEl.textContent = STR.connecting;
      form.hidden = true;
      for (var i = 0; i < candidates.length; i += 1) {
        if (i > 0) statusEl.textContent = STR.switching;
        // Sequential failover: a healthy server short-circuits the list.
        // eslint-disable-next-line no-await-in-loop
        var reachable = await oneShot(probe(candidates[i]), 6000);
        if (reachable) {
          window.location.assign(targetUrl(candidates[i], pendingPath || '/'));
          return;
        }
      }
      showSetupForm(candidates);
    } finally {
      navigating = false;
    }
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var server = normalizeServer(input.value);
    if (!server) return;
    try { localStorage.setItem(SERVER_KEY, server); } catch (e) { /* ignore */ }
    navigate();
  });

  // Deep links arriving while the shell page is shown (second click on a
  // hush:// link while the window is still here).
  if (tauri && tauri.event && typeof tauri.event.listen === 'function') {
    tauri.event.listen('hush:deep-link', function (event) {
      pendingPath = String(event.payload || '');
      navigate();
    }).catch(function () { /* event bridge unavailable */ });
  }

  // Manual update check (also available on the web pages in-app via the
  // hush:update-available banner). Falls back to the releases page when
  // the Tauri bridge cannot run the installer.
  var pendingUpdate = null;
  function invoke(name, args) {
    if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
      return tauri.core.invoke(name, args || {});
    }
    // v15.9: __TAURI_INTERNALS__ fallback for pages where __TAURI__ is absent.
    if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
      return window.__TAURI_INTERNALS__.invoke(name, args || {});
    }
    return Promise.reject(new Error('no tauri bridge'));
  }
  function errorText(error) {
    if (!error) return 'unknown error';
    return typeof error === 'string' ? error : String(error.message || error);
  }
  function setUpdateStatus(text) {
    if (!updateStatusEl) return;
    updateStatusEl.textContent = text;
    updateStatusEl.hidden = !text;
  }
  if (updateCheckBtn) {
    updateCheckBtn.addEventListener('click', function () {
      setUpdateStatus(STR.checking);
      invoke('check_for_update')
        .then(function (info) {
          if (info && info.version) {
            pendingUpdate = info;
            if (updateNowBtn) updateNowBtn.hidden = false;
            // v15.24: updateFound has no %v placeholder — the version is
            // appended directly instead of a dead replace.
            setUpdateStatus(STR.updateFound + ' (' + info.version + ')');
          } else {
            pendingUpdate = null;
            if (updateNowBtn) updateNowBtn.hidden = true;
            setUpdateStatus(STR.upToDate);
          }
        })
        .catch(function (error) {
          // v15.9: show the real reason; do NOT auto-open the releases page
          // for a failed manual check — the user just pressed the button.
          setUpdateStatus(STR.updateFailed + ' (' + errorText(error) + ')');
        });
    });
  }
  if (updateNowBtn) {
    updateNowBtn.addEventListener('click', function () {
      if (!pendingUpdate) return;
      updateNowBtn.disabled = true;
      setUpdateStatus(STR.downloading);
      // v15.9: single Rust command (check + download + launch), one retry,
      // then open the direct installer link — never dead-end.
      function attemptInstall(retriesLeft) {
        return invoke('install_update')
          .then(function () { setUpdateStatus(STR.installing); })
          .catch(function (error) {
            if (retriesLeft > 0) {
              setUpdateStatus(STR.downloading);
              return new Promise(function (resolve) { setTimeout(resolve, 800); })
                .then(function () { return attemptInstall(retriesLeft - 1); });
            }
            setUpdateStatus(STR.updateFailed + ' (' + errorText(error) + ')');
            var target = (pendingUpdate && pendingUpdate.assetUrl) || STR.releasesPage;
            window.open(target, '_blank');
            if (updateNowBtn) updateNowBtn.disabled = false;
            return null;
          });
      }
      attemptInstall(1);
    });
  }
  // "Start with the system" toggle (tauri-plugin-autostart via Rust).
  if (autostartToggle) {
    invoke('get_autostart')
      .then(function (enabled) { autostartToggle.checked = Boolean(enabled); })
      .catch(function () { /* bridge unavailable: leave unchecked */ });
    autostartToggle.addEventListener('change', function () {
      invoke('set_autostart', { enabled: autostartToggle.checked })
        .catch(function () { autostartToggle.checked = !autostartToggle.checked; });
    });
  }

  // Cold-start deep link stored by Rust, then connect.
  var boot = Promise.resolve(pendingPath);
  if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
    boot = tauri.core.invoke('get_pending_deep_link')
      .then(function (path) { if (path) pendingPath = String(path); })
      .catch(function () { /* no pending link */ });
  }
  boot.then(navigate);
})();
