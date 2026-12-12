/**
 * Hush desktop shell start page.
 *
 * The native window loads this tiny local page first. It:
 * 1. asks Rust for a pending deep link (hush://r/CODE, server invites…),
 * 2. probes the configured Hush server (saved, default http://localhost:3000),
 * 3. navigates the webview into the real Hush web app at that server —
 *    the same app, inside a feather-light native window (no Electron).
 *
 * If the server is unreachable it shows a friendly setup form in the
 * visitor's browser language (Arabic when the browser/OS is Arabic).
 */
(function () {
  var SERVER_KEY = 'hush:desktop-server';
  var DEFAULT_SERVER = 'http://localhost:3000';
  var isAr = String(navigator.language || 'en').toLowerCase().indexOf('ar') === 0;
  document.documentElement.lang = isAr ? 'ar' : 'en';
  document.documentElement.dir = isAr ? 'rtl' : 'ltr';

  var STR = isAr
    ? {
        title: 'جارٍ فتح Hush…',
        connecting: 'جارٍ الاتصال بالخادم…',
        notFound: 'تعذّر الوصول إلى خادم Hush على هذا العنوان. شغّل خادم Hush أو أدخل عنوان الخادم الذي تثق به:',
        label: 'عنوان خادم Hush الخاص بك',
        submit: 'اتصال',
        hint: 'شغّل Hush على هذا الجهاز بـ npm start، أو وجّه التطبيق إلى أي خادم Hush تثق به.',
        pendingLink: 'وصل رابط دعوة — سنفتحه فور ضبط الخادم.'
      }
    : {
        title: 'Opening Hush…',
        connecting: 'Connecting to your server…',
        notFound: 'Could not reach a Hush server at that address. Start Hush or enter the address of a server you trust:',
        label: 'Your Hush server address',
        submit: 'Connect',
        hint: 'Run Hush on this computer with npm start, or point the app at any Hush server you trust.',
        pendingLink: 'An invite link arrived — it will open as soon as the server is set.'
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

  var tauri = window.__TAURI__ || null;
  var pendingPath = '';

  function savedServer() {
    try {
      var saved = localStorage.getItem(SERVER_KEY);
      if (saved) return saved.replace(/\/+$/, '');
    } catch (e) { /* storage unavailable */ }
    return DEFAULT_SERVER;
  }

  function normalizeServer(value) {
    var raw = String(value || '').trim();
    if (!raw) return '';
    if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
    try { return new URL(raw).origin; } catch (e) { return ''; }
  }

  function probe(server) {
    // Rust probe: plain TCP reachability (works for http and https servers,
    // no CORS involved). Falls back to a no-cors fetch outside Tauri.
    if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
      return tauri.core.invoke('probe_server', { url: server })
        .then(function (ok) { return Boolean(ok); })
        .catch(function () { return false; });
    }
    return fetch(server + '/api/health', { mode: 'no-cors', cache: 'no-store' })
      .then(function () { return true; })
      .catch(function () { return false; });
  }

  function oneShot(url, ms) {
    return Promise.race([
      url,
      new Promise(function (resolve) { setTimeout(function () { resolve(false); }, ms); })
    ]);
  }

  function navigate() {
    var server = savedServer();
    input.value = server;
    statusEl.textContent = STR.connecting;
    form.hidden = true;
    return oneShot(probe(server), 3500).then(function (reachable) {
      if (!reachable) {
        statusEl.textContent = STR.notFound;
        form.hidden = false;
        if (pendingPath) {
          linkHint.hidden = false;
          linkHint.textContent = STR.pendingLink;
        }
        return;
      }
      window.location.assign(server + (pendingPath || '/'));
    });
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

  // Cold-start deep link stored by Rust, then connect.
  var boot = Promise.resolve(pendingPath);
  if (tauri && tauri.core && typeof tauri.core.invoke === 'function') {
    boot = tauri.core.invoke('get_pending_deep_link')
      .then(function (path) { if (path) pendingPath = String(path); })
      .catch(function () { /* no pending link */ });
  }
  boot.then(navigate);
})();
