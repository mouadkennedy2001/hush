/**
 * Responsive "More" menu for the landing header (v15.11; extended to
 * tablets in v15.13).
 *
 * On narrow screens (<=1024px) the secondary utility actions
 * (data-nav-more-skip) and the section links are collapsed behind a
 * "More" button so the sticky header stays one calm row instead of
 * wrapping. Essential actions (ping, Hush Store, Designer) always stay
 * visible. This module only toggles the `is-more-open` class on the
 * header; all layout lives in mobile.css, so no-JS and wide screens
 * keep the full row untouched.
 */

const MOBILE_QUERY = '(max-width: 1024px)';

export function initNavMore() {
  const button = document.querySelector('[data-nav-more-btn]');
  if (!button) return;
  const header = button.closest('.site-nav') || button.closest('header') || document;
  if (button.dataset.navMoreBound === '1') return;
  button.dataset.navMoreBound = '1';

  const setOpen = (open) => {
    header.classList.toggle('is-more-open', open);
    button.setAttribute('aria-expanded', String(open));
  };
  const isOpen = () => header.classList.contains('is-more-open');

  button.addEventListener('click', () => setOpen(!isOpen()));

  header.addEventListener('click', (event) => {
    // Choosing anything inside the expanded panel (a section link or a
    // utility action) folds the header back to its compact form.
    if (!isOpen()) return;
    if (event.target.closest?.('.nav-links a, [data-nav-more-skip]')) setOpen(false);
  });

  document.addEventListener('click', (event) => {
    if (!isOpen()) return;
    if (!header.contains?.(event.target)) setOpen(false);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) {
      setOpen(false);
      button.focus?.();
    }
  });

  // Growing past the mobile breakpoint always returns to the full row.
  try {
    const media = window.matchMedia(MOBILE_QUERY);
    const onChange = (event) => { if (!event.matches) setOpen(false); };
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange);
    else if (typeof media.addListener === 'function') media.addListener(onChange);
  } catch { /* older browser: the toggle still works */ }
}
