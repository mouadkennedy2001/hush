/**
 * Hush Ads (v15.9) — tiny self-promo cards that earn Hush Coins.
 *
 * Once (sometimes twice) a day, per device, the server allows 1 ad coin
 * (see dailyAdLimit in src/store-store.js). This card appears after a
 * short random delay only when the wallet says a coin is still earnable
 * today. Watching is honest: a 3-second progress bar runs, then the
 * visitor claims +1 coin via POST /api/store/:deviceId/coins/ad.
 * Dismissing hides it for the session. Never blocks the page.
 */
(function () {
  var DISMISSED_KEY = 'hush:adDismissedDay';
  var shown = false;

  function isAr() {
    var lang = (document.documentElement.lang || navigator.language || 'en').toLowerCase();
    return lang.indexOf('ar') === 0;
  }
  function text(en, ar) { return isAr() ? ar : en; }

  function deviceId() {
    try {
      var existing = localStorage.getItem('hush:device');
      if (existing) return existing;
      var created = (window.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : 'dev-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      localStorage.setItem('hush:device', created);
      return created;
    } catch (e) {
      return '';
    }
  }

  function dismissedToday() {
    try {
      return sessionStorage.getItem(DISMISSED_KEY) === new Date().toISOString().slice(0, 10);
    } catch (e) { return false; }
  }
  function rememberDismissed() {
    try { sessionStorage.setItem(DISMISSED_KEY, new Date().toISOString().slice(0, 10)); } catch (e) { /* ignore */ }
  }

  var PROMOS = [
    ['Hush Designer is live', 'Design frames, banners and packs — publish them free or for Hush Coins.', 'مصمم Hush متاح الآن', 'صمّم إطارات وبنرات وحزمًا — وانشرها مجانًا أو بعملات Hush.'],
    ['Hush Store has new looks', 'Animated frames and glowing names are waiting in the Store.', 'تشكيلات جديدة في متجر Hush', 'إطارات متحركة وأسماء متوهجة بانتظارك في المتجر.'],
    ['Earn Hush Coins daily', 'Watch this short card once a day and spend coins on designer items.', 'اكسب عملات Hush يوميًا', 'شاهد هذه البطاقة مرة يوميًا وأنفق العملات على تصاميم المصممين.'],
    ['Your public profile', 'Set your name and decorations at /store — then share your link.', 'بروفايلك العام', 'اضبط اسمك وزينتك من /store ثم شارك رابطك.']
  ];

  function el(tag, cls, txt) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (txt != null) node.textContent = txt;
    return node;
  }

  async function requestJson(url, options) {
    var response = await fetch(url, Object.assign({
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }
    }, options || {}));
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var error = new Error(data.error || 'ad-request-failed');
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function publishBalance(balance) {
    document.querySelectorAll('[data-coin-balance]').forEach(function (node) {
      node.textContent = String(balance);
    });
    try { window.dispatchEvent(new CustomEvent('hush:coins-changed', { detail: { balance: balance } })); } catch (e) { /* ignore */ }
  }

  function showCard(balance) {
    if (shown || !document.body || dismissedToday()) return;
    shown = true;
    var promo = PROMOS[Math.floor(Math.random() * PROMOS.length)];

    var card = el('aside', 'hush-ad-card');
    card.setAttribute('role', 'complementary');
    card.setAttribute('aria-label', text('Hush promotion', 'ترويج Hush'));

    var head = el('div', 'hush-ad-head');
    var eyebrow = el('span', 'hush-ad-eyebrow', text('Hush · Ad', 'Hush · إعلان'));
    var close = el('button', 'hush-ad-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', text('Close', 'إغلاق'));
    head.append(eyebrow, close);

    var title = el('strong', 'hush-ad-title', isAr() ? promo[2] : promo[0]);
    var body = el('p', 'hush-ad-body', isAr() ? promo[3] : promo[1]);

    // v15.10: self-playing animated "video" scene inside the card —
    // pure CSS motion (no external video file), plus a caption that
    // cycles while watching. Reduced-motion users get a static scene.
    var stage = el('div', 'hush-ad-stage');
    stage.setAttribute('aria-hidden', 'true');
    var stageSky = el('div', 'hush-ad-stage-sky');
    var stageLogo = el('span', 'hush-ad-stage-logo', 'Hush');
    var stageCoin = el('span', 'hush-ad-stage-coin', '+1');
    var orbitA = el('span', 'hush-ad-orbit hush-ad-orbit-a', '');
    var orbitB = el('span', 'hush-ad-orbit hush-ad-orbit-b', '');
    var orbitC = el('span', 'hush-ad-orbit hush-ad-orbit-c', '');
    var caption = el('span', 'hush-ad-stage-caption', isAr() ? 'غرف هادئة للصوت والفيديو والنص' : 'Quiet rooms for voice, video and text');
    stageSky.append(orbitA, orbitB, orbitC, stageLogo, stageCoin);
    stage.append(stageSky, caption);
    var CAPTIONS = isAr()
      ? ['غرف هادئة للصوت والفيديو والنص', 'صمّم زينتك في مصمم Hush', 'اكسب عملة اليوم من هذا الإعلان']
      : ['Quiet rooms for voice, video and text', 'Design your look in Hush Designer', 'Earn today’s coin from this ad'];

    var progressWrap = el('div', 'hush-ad-progress');
    var progressBar = el('span', 'hush-ad-progress-bar');
    progressWrap.append(progressBar);

    var actions = el('div', 'hush-ad-actions');
    var watchBtn = el('button', 'btn btn-primary btn-sm hush-ad-watch', text('Watch 3s · earn 1 coin', 'شاهد 3 ثوانٍ · اكسب عملة'));
    watchBtn.type = 'button';
    var claimBtn = el('button', 'btn btn-quiet btn-sm hush-ad-claim', text('Claim 1 coin', 'اطلب العملة'));
    claimBtn.type = 'button';
    claimBtn.disabled = true;
    var status = el('span', 'hush-ad-status');
    status.setAttribute('role', 'status');
    actions.append(watchBtn, claimBtn, status);

    close.addEventListener('click', function () {
      rememberDismissed();
      card.remove();
    });

    watchBtn.addEventListener('click', function () {
      watchBtn.disabled = true;
      stage.classList.add('is-playing');
      progressBar.style.width = '100%';
      status.textContent = text('Watching…', 'جارٍ المشاهدة…');
      var step = 0;
      var captionTimer = setInterval(function () {
        step += 1;
        if (step < CAPTIONS.length) caption.textContent = CAPTIONS[step];
      }, 1000);
      setTimeout(function () {
        clearInterval(captionTimer);
        claimBtn.disabled = false;
        status.textContent = text('Done — claim your coin.', 'تم — اطلب عملتك.');
      }, 3000);
    });

    claimBtn.addEventListener('click', async function () {
      claimBtn.disabled = true;
      var id = deviceId();
      if (!id) return;
      try {
        var data = await requestJson('/api/store/' + encodeURIComponent(id) + '/coins/ad', {
          method: 'POST',
          body: JSON.stringify({})
        });
        var wallet = data.wallet || {};
        if (typeof wallet.balance === 'number') publishBalance(wallet.balance);
        status.textContent = text('+1 Hush Coin earned.', 'كسبت عملة Hush واحدة.');
        watchBtn.hidden = true;
        claimBtn.hidden = true;
        setTimeout(function () { card.remove(); }, 2200);
      } catch (error) {
        claimBtn.disabled = false;
        status.textContent = (error && error.status === 429)
          ? text('Today’s ad coins are done — come back tomorrow.', 'انتهت عملات إعلانات اليوم — عد غدًا.')
          : text('Could not claim. Please try again.', 'تعذّر الطلب. حاول مرة أخرى.');
      }
    });

    card.append(head, stage, title, body, progressWrap, actions);
    document.body.appendChild(card);
    if (typeof balance === 'number') publishBalance(balance);
  }

  async function maybeShow() {
    if (dismissedToday()) return;
    var id = deviceId();
    if (!id) return;
    try {
      var data = await requestJson('/api/store/' + encodeURIComponent(id) + '/coins/wallet');
      var wallet = data.wallet || {};
      if (typeof wallet.balance === 'number') publishBalance(wallet.balance);
      if (wallet.adRemainingToday > 0) showCard(wallet.balance);
    } catch (e) { /* ads are optional — never break the page */ }
  }

  function boot() {
    // Random-ish entrance: 6–16s after load, once per page view at most.
    var delay = 6000 + Math.floor(Math.random() * 10000);
    setTimeout(function () { maybeShow(); }, delay);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // Pages (designer/store) may request an ad immediately (e.g. an
  // "earn a coin" button) instead of waiting for the random entrance.
  window.HushAds = {
    showNow: function () { maybeShow(); }
  };
})();
