// Site announcement + maintenance banner (v15.15).
// Fetches the public /api/admin/announcement state set from the encrypted
// admin panel and shows a slim bar at the top of public pages. All text is
// rendered with textContent — the announcement can never inject markup.
(function showAnnouncement() {
  if (typeof document === 'undefined' || document.querySelector('.site-announcement')) return;

  function pickText(data) {
    const lang = String(document.documentElement.lang || 'en').toLowerCase();
    const localized = lang.startsWith('ar') ? data.announcementAr : data.announcementEn;
    return String(localized || data.announcementEn || data.announcementAr || '').trim();
  }

  fetch('/api/admin/announcement', { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (!data) return;
      const text = pickText(data);
      const maintenance = data.maintenance === true;
      if (!text && !maintenance) return;

      const bar = document.createElement('div');
      bar.className = 'site-announcement' + (maintenance ? ' is-maintenance' : '');
      bar.setAttribute('role', 'status');

      const label = document.createElement('span');
      label.className = 'site-announcement-text';
      const fallback = String(document.documentElement.lang || 'en').toLowerCase().startsWith('ar')
        ? 'الموقع في وضع الصيانة مؤقتًا — قد لا تعمل بعض الميزات.'
        : 'Hush is in maintenance mode — some features may be unavailable.';
      label.textContent = text || fallback;
      bar.appendChild(label);

      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'site-announcement-close';
      dismiss.setAttribute('aria-label', 'Dismiss');
      dismiss.textContent = '×';
      dismiss.addEventListener('click', () => bar.remove());
      bar.appendChild(dismiss);

      if (document.body.firstChild) {
        document.body.insertBefore(bar, document.body.firstChild);
      } else {
        document.body.appendChild(bar);
      }
    })
    .catch(() => { /* announcements are best-effort chrome, never break the page */ });
})();
