/**
 * Skeleton loading placeholders (v15.18).
 *
 * Pure DOM construction (createElement + textContent-free, no markup from
 * user data) mirroring the real surfaces: message rows, people/member rows
 * and store catalog cards. `show*` clears any previous skeleton first and
 * flags the container with aria-busy; `clearSkeleton` removes the
 * placeholders and the flag. Styles live in /css/skeleton.css and follow
 * the design tokens, so they adapt to light/dark automatically.
 */

function el(tagName, className) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  return node;
}

export function clearSkeleton(container) {
  if (!container) return;
  for (const node of container.querySelectorAll(':scope > .skel-wrap, :scope > .skel-card')) {
    node.remove();
  }
  container.removeAttribute('aria-busy');
}

function mountWrap(container) {
  if (!container) return null;
  clearSkeleton(container);
  const wrap = el('div', 'skel-wrap');
  wrap.setAttribute('aria-hidden', 'true');
  container.append(wrap);
  container.setAttribute('aria-busy', 'true');
  return wrap;
}

function avatarAndLines(lineWidths) {
  const row = el('div', 'skel-row');
  row.append(el('span', 'skel-avatar skel-shimmer'));
  const lines = el('div', 'skel-lines');
  lines.append(el('span', 'skel-bar skel-bar-name skel-shimmer'));
  for (const width of lineWidths) {
    const bar = el('span', 'skel-bar skel-shimmer');
    bar.style.width = `${width}%`;
    lines.append(bar);
  }
  row.append(lines);
  return row;
}

const MESSAGE_WIDTHS = [[78, 52], [64], [86, 44], [58, 70], [74]];

export function showSkeletonMessages(container, count = 5) {
  const wrap = mountWrap(container);
  if (!wrap) return;
  const total = Math.max(1, Math.min(10, Math.trunc(count) || 0));
  for (let index = 0; index < total; index += 1) {
    wrap.append(avatarAndLines(MESSAGE_WIDTHS[index % MESSAGE_WIDTHS.length]));
  }
}

export function showSkeletonRows(container, count = 4) {
  const wrap = mountWrap(container);
  if (!wrap) return;
  const total = Math.max(1, Math.min(10, Math.trunc(count) || 0));
  for (let index = 0; index < total; index += 1) {
    wrap.append(avatarAndLines([82]));
  }
}

export function showSkeletonCards(container, count = 6) {
  if (!container) return;
  clearSkeleton(container);
  const total = Math.max(1, Math.min(12, Math.trunc(count) || 0));
  container.setAttribute('aria-busy', 'true');
  for (let index = 0; index < total; index += 1) {
    const card = el('div', 'skel-card');
    card.setAttribute('aria-hidden', 'true');
    card.append(el('span', 'skel-thumb skel-shimmer'));
    card.append(el('span', 'skel-bar skel-bar-name skel-shimmer'));
    card.append(el('span', 'skel-bar skel-shimmer'));
    card.append(el('span', 'skel-bar skel-bar-short skel-shimmer'));
    container.append(card);
  }
}
