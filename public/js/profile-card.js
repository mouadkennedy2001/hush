/**
 * Lightweight profile popover (shared by the room and server pages).
 *
 * There was previously no way to inspect a member in-place: clicking a
 * person row / voice occupant / message author now opens this card anchored
 * to the clicked element. It shows the avatar, name + owner badges, an
 * optional role/device label, and — when the viewer allows it and the member
 * is playing — the "Playing X · platform" activity block.
 */

import { t } from './i18n.js';
import { renderProfileAvatar } from './profile-store.js';
import { appendOwnerBadges } from './owner-badges.js';
import { cleanClientActivity, activityPlatformLabel, formatDurationMs } from './activity.js';
import { resolveGameArt, fetchPlayerCount, formatPlayerCount } from './game-art.js';

let openCard = null;
let openAnchor = null;
let detachHandlers = null;
let detachPlayersTimer = null;

function el(tagName, className, text) {
  const node = document.createElement(tagName);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function closeProfileCard() {
  if (openCard) openCard.remove();
  openCard = null;
  openAnchor = null;
  if (detachHandlers) {
    detachHandlers();
    detachHandlers = null;
  }
  if (detachPlayersTimer) {
    clearInterval(detachPlayersTimer);
    detachPlayersTimer = null;
  }
}

function onDocumentPointerDown(event) {
  if (!openCard) return;
  if (openCard.contains(event.target)) return;
  if (openAnchor && openAnchor.contains(event.target)) return;
  closeProfileCard();
}

function onKeyDown(event) {
  if (event.key === 'Escape') closeProfileCard();
}

function positionCard(card, anchor) {
  const rect = anchor.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const gap = 8;
  let left = rect.left;
  let top = rect.bottom + gap;
  if (top + cardRect.height > window.innerHeight - gap) top = Math.max(gap, rect.top - cardRect.height - gap);
  if (left + cardRect.width > window.innerWidth - gap) left = Math.max(gap, window.innerWidth - cardRect.width - gap);
  if (left < gap) left = gap;
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

/**
 * Open the profile card for a person.
 * data: { name, pictureUrl, badgesOwner (person-like object for
 * appendOwnerBadges), activity, roleLabel, deviceLabel, isYou }
 */
export function openProfileCard(anchor, data = {}) {
  if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return;
  closeProfileCard();

  const name = String(data.name || '?');
  const card = el('div', 'profile-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', t('activity.viewProfile'));

  const head = el('div', 'profile-card-head');
  const avatar = el('span', 'profile-card-avatar');
  renderProfileAvatar(avatar, data.pictureUrl || '', name.slice(0, 2).toUpperCase());
  const who = el('div', 'profile-card-who');
  const nameRow = el('span', 'profile-card-name');
  nameRow.append(document.createTextNode(name));
  appendOwnerBadges(nameRow, data.badgesOwner || data);
  who.append(nameRow);
  const subLabels = [];
  if (data.isYou) subLabels.push(t('chat.you'));
  if (data.roleLabel) subLabels.push(data.roleLabel);
  if (data.deviceLabel) subLabels.push(data.deviceLabel);
  if (subLabels.length) who.append(el('span', 'profile-card-sub', subLabels.join(' · ')));
  head.append(avatar, who);
  card.append(head);

  const activity = cleanClientActivity(data.activity);
  const block = el('div', 'profile-card-activity');
  let artImg = null;
  let playersLine = null;
  if (activity) {
    // Steam capsule banner (v15.20): inserted once artwork resolves; the
    // gamepad icon hides itself when the banner loads successfully.
    artImg = el('img', 'profile-card-art');
    artImg.alt = '';
    artImg.hidden = true;
    const row = el('div', 'profile-card-activity-row');
    const icon = el('span', 'profile-card-activity-icon');
    icon.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-gamepad"></use></svg>';
    const textWrap = el('div', 'profile-card-activity-text');
    const platform = activityPlatformLabel(activity.platform);
    textWrap.append(el('strong', 'profile-card-activity-title',
      platform ? t('activity.playingOn', { name: activity.name, platform }) : t('activity.playing', { name: activity.name })));
    const bits = [];
    if (activity.startedAt) {
      bits.push(t('activity.forDuration', { duration: formatDurationMs(Date.now() - activity.startedAt) }));
    }
    if (activity.source === 'manual') bits.push(t('activity.modeManual'));
    if (bits.length) textWrap.append(el('span', 'profile-card-activity-sub', bits.join(' · ')));
    playersLine = el('span', 'profile-card-players');
    playersLine.hidden = true;
    textWrap.append(playersLine);
    row.append(icon, textWrap);
    block.append(artImg, row);
    block.dataset.activityName = activity.name;
    block.dataset.activityAppid = activity.appid || '';
  } else {
    block.append(el('span', 'profile-card-activity-none', t('activity.notPlaying')));
  }
  card.append(block);

  document.body.append(card);
  openCard = card;
  openAnchor = anchor;
  positionCard(card, anchor);

  if (activity && artImg && playersLine) {
    void (async () => {
      const art = await resolveGameArt(activity).catch(() => null);
      if (!art || openCard !== card) return;
      artImg.src = art.capsuleUrl;
      artImg.referrerPolicy = 'no-referrer';
      artImg.decoding = 'async';
      artImg.addEventListener('load', () => {
        if (openCard !== card) return;
        artImg.hidden = false;
        block.classList.add('has-art');
        block.querySelector('.profile-card-activity-icon')?.classList.add('is-hidden');
        positionCard(card, anchor);
      }, { once: true });
      artImg.addEventListener('error', () => { artImg.remove(); }, { once: true });

      const refreshPlayers = async () => {
        const { available, count } = await fetchPlayerCount(art.appid).catch(() => ({ available: false, count: null }));
        if (openCard !== card || !available || count == null) return;
        playersLine.textContent = t('activity.playingCount', { count: formatPlayerCount(count) });
        playersLine.hidden = false;
        positionCard(card, anchor);
      };
      await refreshPlayers();
      if (openCard === card) {
        detachPlayersTimer = setInterval(() => { void refreshPlayers(); }, 60_000);
      }
    })();
  }

  const onScroll = () => { if (openCard) positionCard(openCard, anchor); };
  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('resize', onScroll, true);
  window.addEventListener('scroll', onScroll, true);
  detachHandlers = () => {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', onScroll, true);
    window.removeEventListener('scroll', onScroll, true);
  };
}
