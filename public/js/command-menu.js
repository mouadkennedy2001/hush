/**
 * Hush Commander (v15.6, formerly the visual commands menu).
 *
 * A big friendly button in the composer opens a searchable dialog that
 * lists every command grouped by what it does — no need to memorize names.
 * Search understands prefixes, substrings, fuzzy letter sequences and both
 * English/Arabic summaries; quick filter chips narrow by group; the most
 * recently used commands float to the top; and the whole dialog can be
 * driven with the keyboard (arrows + Enter). Picking a command fills the
 * composer (and runs it right away when it takes no argument), so it flows
 * through the exact same send path as typing it by hand.
 */

import { COMMAND_SUGGESTIONS, suggestionSummary } from './chat-commands.js';
import { getLanguage } from './i18n.js';

/** Commands that run immediately with no argument. */
export const ARGLESS_COMMANDS = new Set([
  'help', 'flip', 'time', 'now', 'ping', 'stats', 'who', 'guard', 'invite',
  'clear', 'version', 'joke', 'quote',
  'mic', 'cam', 'screen', 'hand', 'deafen', 'focus',
  'night', 'day', 'large', 'small', 'unpin', 'export'
]);

const GROUPS = Object.freeze([
  {
    key: 'fun',
    en: 'Fun & helpers',
    ar: 'ترفيه ومساعدة',
    names: ['help', 'me', 'shrug', 'joke', 'quote', 'mood', 'afk', 'roll', 'flip', '8ball', 'calc']
  },
  {
    key: 'call',
    en: 'Calls & media',
    ar: 'المكالمات والوسائط',
    names: ['play', 'mic', 'cam', 'screen', 'hand', 'deafen', 'focus']
  },
  {
    key: 'look',
    en: 'Look & language',
    ar: 'المظهر واللغة',
    names: ['night', 'day', 'large', 'small', 'lang']
  },
  {
    key: 'chat',
    en: 'Chat tools',
    ar: 'أدوات المحادثة',
    names: ['pin', 'unpin', 'search', 'copy', 'export', 'poll', 'remind', 'clear']
  },
  {
    key: 'info',
    en: 'Info',
    ar: 'معلومات',
    names: ['time', 'now', 'ping', 'stats', 'who', 'whois', 'guard', 'audit', 'invite', 'version']
  }
]);

const RECENT_KEY = 'hush:commander:recent:v1';
const MAX_RECENT = 6;

function label(en, ar) {
  return getLanguage() === 'ar' ? ar : en;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function groupedCommands() {
  const byName = new Map(COMMAND_SUGGESTIONS.map((command) => [command.name, command]));
  const used = new Set();
  const groups = GROUPS.map((group) => ({
    ...group,
    commands: group.names.map((name) => byName.get(name)).filter((command) => {
      if (!command) return false;
      used.add(command.name);
      return true;
    })
  })).filter((group) => group.commands.length);
  const rest = COMMAND_SUGGESTIONS.filter((command) => !used.has(command.name));
  if (rest.length) {
    groups.push({
      key: 'more',
      en: 'More',
      ar: 'المزيد',
      commands: rest
    });
  }
  return groups;
}

function loadRecent() {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const known = new Set(COMMAND_SUGGESTIONS.map((command) => command.name));
    return raw.filter((name) => typeof name === 'string' && known.has(name)).slice(0, MAX_RECENT);
  } catch { return []; }
}

function rememberRecent(name) {
  try {
    const next = [name, ...loadRecent().filter((item) => item !== name)].slice(0, MAX_RECENT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* storage blocked: recents are a nicety, never an error */ }
}

function isSubsequence(needle, haystack) {
  let at = 0;
  for (const ch of haystack) {
    if (ch === needle[at]) at += 1;
    if (at >= needle.length) return true;
  }
  return at >= needle.length;
}

/** Higher is a better match. 0 means "no match". */
function commandScore(command, needle) {
  if (!needle) return 1;
  const name = command.name.toLowerCase();
  if (name === needle) return 100;
  const aliases = (command.aliases || []).map((alias) => String(alias).toLowerCase());
  if (aliases.includes(needle)) return 95;
  if (name.startsWith(needle)) return 90;
  if (aliases.some((alias) => alias.startsWith(needle))) return 85;
  if (name.includes(needle)) return 70;
  if (aliases.some((alias) => alias.includes(needle))) return 65;
  if (isSubsequence(needle, name) || aliases.some((alias) => isSubsequence(needle, alias))) return 50;
  if (suggestionSummary(command, 'en').toLowerCase().includes(needle)) return 40;
  if (suggestionSummary(command, 'ar').includes(needle)) return 40;
  return 0;
}

/**
 * @param {object} input
 * @param {HTMLElement} input.button  the `/` button that opens the menu
 * @param {HTMLInputElement|HTMLTextAreaElement} input.input composer field
 * @param {function} [input.onPick]   called with (command, runsImmediately)
 */
export function attachCommandMenu({ button, input, onPick = null } = {}) {
  if (!button || !input) return { open() {}, close() {} };
  let dialog = null;
  let listEl = null;
  let searchEl = null;
  let filtersEl = null;
  let subtitleEl = null;
  let activeFilter = 'all';
  let visibleRows = [];
  let activeIndex = 0;

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el('dialog', 'commands-dialog');
    dialog.setAttribute('aria-labelledby', 'commands-dialog-title');
    const inner = el('div', 'commands-dialog-inner');
    const head = el('div', 'dialog-head');
    const title = el('h2', '', 'Hush Commander');
    title.id = 'commands-dialog-title';
    const close = el('button', 'icon-button dialog-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', label('Close Hush Commander', 'إغلاق قائد أوامر Hush'));
    close.addEventListener('click', () => dialog.close());
    head.append(title, close);

    subtitleEl = el('p', 'commands-subtitle');

    searchEl = el('input', 'commands-search');
    searchEl.type = 'search';
    searchEl.setAttribute('role', 'combobox');
    searchEl.setAttribute('aria-expanded', 'true');
    searchEl.setAttribute('aria-controls', 'commander-list');
    searchEl.addEventListener('input', () => { activeIndex = 0; render(); });

    filtersEl = el('div', 'commands-filters');
    filtersEl.setAttribute('role', 'group');
    filtersEl.setAttribute('aria-label', label('Filter commands by group', 'فلترة الأوامر حسب المجموعة'));

    listEl = el('div', 'commands-list');
    listEl.id = 'commander-list';
    listEl.setAttribute('role', 'listbox');
    listEl.setAttribute('aria-label', label('Hush Commander commands', 'أوامر قائد أوامر Hush'));

    inner.append(head, subtitleEl, searchEl, filtersEl, listEl);
    dialog.append(inner);
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('keydown', onDialogKeydown);
    document.body.append(dialog);
    return dialog;
  }

  function setActive(index, { scroll = true } = {}) {
    if (!visibleRows.length) return;
    activeIndex = ((index % visibleRows.length) + visibleRows.length) % visibleRows.length;
    visibleRows.forEach((row, at) => {
      const on = at === activeIndex;
      row.classList.toggle('is-active', on);
      row.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const active = visibleRows[activeIndex];
    if (active) {
      searchEl?.setAttribute('aria-activedescendant', active.id);
      if (scroll) {
        try { active.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
    }
  }

  function onDialogKeydown(event) {
    if (!visibleRows.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActive(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActive(visibleRows.length - 1);
    } else if (event.key === 'Enter' && document.activeElement === searchEl) {
      event.preventDefault();
      const row = visibleRows[activeIndex];
      if (row) row.click();
    }
  }

  function makeRow(command) {
    const row = el('button', 'commands-row');
    row.type = 'button';
    row.id = `commander-row-${command.name}`;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    row.dataset.commandName = command.name;
    const immediate = ARGLESS_COMMANDS.has(command.name);
    row.append(
      el('span', 'commands-row-name', `/${command.name}`),
      el('span', 'commands-row-usage', command.usage),
      el('span', 'commands-row-summary', suggestionSummary(command, getLanguage())),
      el('span', 'commands-row-badge', immediate
        ? label('Runs instantly', 'يعمل فورًا')
        : label('Needs text after it', 'يحتاج نصًا بعده'))
    );
    const index = visibleRows.length;
    row.addEventListener('click', () => {
      dialog.close();
      pick(command);
    });
    row.addEventListener('mouseenter', () => setActive(index, { scroll: false }));
    visibleRows.push(row);
    return row;
  }

  function renderFilters(groups) {
    if (!filtersEl) return;
    filtersEl.replaceChildren();
    const chips = [
      { key: 'all', en: 'All', ar: 'الكل' },
      ...groups.map((group) => ({ key: group.key, en: group.en, ar: group.ar }))
    ];
    for (const chip of chips) {
      const btn = el('button', chip.key === activeFilter ? 'commands-chip is-active' : 'commands-chip', label(chip.en, chip.ar));
      btn.type = 'button';
      btn.setAttribute('aria-pressed', chip.key === activeFilter ? 'true' : 'false');
      btn.addEventListener('click', () => {
        activeFilter = chip.key;
        activeIndex = 0;
        render();
        searchEl?.focus();
      });
      filtersEl.append(btn);
    }
  }

  function render() {
    if (!listEl) return;
    const title = dialog.querySelector('#commands-dialog-title');
    if (title) title.textContent = label('Hush Commander', 'قائد أوامر Hush');
    if (subtitleEl) {
      subtitleEl.textContent = label(
        'Every command in one place. Search by name or meaning, tap a group chip, or use arrow keys + Enter.',
        'كل الأوامر في مكان واحد. ابحث بالاسم أو بالمعنى، أو اضغط شريحة مجموعة، أو استخدم الأسهم + Enter.'
      );
    }
    if (searchEl) {
      searchEl.placeholder = label('Search commands… try "dark", "coin" or fuzzy letters', 'ابحث في الأوامر… جرّب "داكن" أو أحرفًا متقطعة');
      searchEl.setAttribute('aria-label', label('Search Hush Commander', 'البحث في قائد أوامر Hush'));
    }
    const needle = String(searchEl?.value || '').trim().toLowerCase().replace(/^\//, '');
    const groups = groupedCommands();
    renderFilters(groups);
    listEl.replaceChildren();
    visibleRows = [];

    const addGroup = (titleText, commands) => {
      if (!commands.length) return;
      if (titleText) listEl.append(el('h3', 'commands-group-title', titleText));
      for (const command of commands) listEl.append(makeRow(command));
    };

    if (needle) {
      const scored = COMMAND_SUGGESTIONS
        .map((command) => ({ command, score: commandScore(command, needle) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);
      addGroup(null, scored.map((entry) => entry.command));
    } else {
      if (activeFilter === 'all') {
        const byName = new Map(COMMAND_SUGGESTIONS.map((command) => [command.name, command]));
        const recent = loadRecent().map((name) => byName.get(name)).filter(Boolean);
        addGroup(label('Recently used', 'المستخدمة مؤخرًا'), recent);
      }
      for (const group of groups) {
        if (activeFilter !== 'all' && group.key !== activeFilter) continue;
        addGroup(label(group.en, group.ar), group.commands);
      }
    }
    if (!visibleRows.length) {
      const empty = el('p', 'muted commands-empty', label(
        'No command matches your search. Try fewer letters, or tap "All" to clear the filter.',
        'لا يوجد أمر مطابق لبحثك. جرّب حروفًا أقل، أو اضغط «الكل» لمسح الفلتر.'
      ));
      listEl.append(empty);
      searchEl?.removeAttribute('aria-activedescendant');
    } else {
      if (activeIndex >= visibleRows.length) activeIndex = 0;
      setActive(activeIndex, { scroll: false });
    }
  }

  function pick(command) {
    rememberRecent(command.name);
    const immediate = ARGLESS_COMMANDS.has(command.name);
    if (typeof onPick === 'function') {
      onPick(command, immediate);
      return;
    }
    input.value = immediate ? `/${command.name}` : `/${command.name} `;
    input.focus();
    try {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    } catch { /* ignore */ }
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function open() {
    ensureDialog();
    if (searchEl) searchEl.value = '';
    activeFilter = 'all';
    activeIndex = 0;
    render();
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    searchEl?.focus();
  }

  button.addEventListener('click', open);
  return {
    open,
    close: () => { try { dialog?.close(); } catch { /* ignore */ } }
  };
}

export default attachCommandMenu;
