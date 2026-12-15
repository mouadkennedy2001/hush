/* PWA bootstrap: register the service worker and wire "Add to Home Screen".
   Loaded as a classic script so it also runs on the 404 page. Inside the
   desktop app (v15.28) install surfaces are removed instead of shown. */
(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () {
        /* HTTP on a LAN address: installability needs HTTPS or localhost. */
      });
    });
  }

  function inDesktopApp() {
    try {
      return window.__HUSH_DESKTOP__ === true
        || sessionStorage.getItem('hush:desktop') === '1'
        || new URLSearchParams(window.location.search).get('desktop') === '1';
    } catch {
      return false;
    }
  }

  var deferredPrompt = null;

  function installButtons() {
    return document.querySelectorAll('[data-pwa-install]');
  }

  function showInstall(show) {
    var visible = show && !inDesktopApp();
    document.documentElement.dataset.canInstall = visible ? '1' : '0';
    installButtons().forEach(function (node) {
      node.hidden = !visible;
    });
  }

  if (inDesktopApp()) {
    installButtons().forEach(function (node) { node.remove(); });
    document.querySelectorAll('[data-hide-in-app]').forEach(function (node) { node.remove(); });
  }

  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault();
    if (inDesktopApp()) {
      deferredPrompt = null;
      showInstall(false);
      return;
    }
    deferredPrompt = event;
    showInstall(true);
  });

  window.addEventListener('appinstalled', function () {
    deferredPrompt = null;
    showInstall(false);
  });

  document.addEventListener('click', function (event) {
    var button = event.target && event.target.closest && event.target.closest('[data-pwa-install]');
    if (!button) return;
    if (inDesktopApp()) {
      button.remove();
      return;
    }
    if (!deferredPrompt) {
      showInstall(false);
      return;
    }
    deferredPrompt.prompt();
    deferredPrompt.userChoice.finally(function () {
      deferredPrompt = null;
      showInstall(false);
    });
  });
})();
