/**
 * Visual slash-command menu (v15.4).
 *
 * A big friendly button in the composer opens a searchable dialog that
 * lists every command grouped by what it does — no need to memorize names.
 * Picking a command fills the composer (and runs it right away when it
 * takes no argument), so it flows through the exact same send path as
 * typing it by hand.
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

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = el('dialog', 'commands-dialog');
    dialog.setAttribute('aria-labelledby', 'commands-dialog-title');
    const inner = el('div', 'commands-dialog-inner');
    const head = el('div', 'dialog-head');
    const title = el('h2', '', '');
    title.id = 'commands-dialog-title';
    const close = el('button', 'icon-button dialog-close', '×');
    close.type = 'button';
    close.addEventListener('click', () => dialog.close());
    head.append(title, close);

    searchEl = el('input', 'commands-search');
    searchEl.type = 'search';
    searchEl.addEventListener('input', render);
    listEl = el('div', 'commands-list');
    inner.append(head, searchEl, listEl);
    dialog.append(inner);
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    document.body.append(dialog);
    return dialog;
  }

  function render() {
    if (!listEl) return;
    const title = dialog.querySelector('#commands-dialog-title');
    if (title) title.textContent = label('Commands', 'الأوامر');
    if (searchEl) {
      searchEl.placeholder = label('Search commands…', 'ابحث في الأوامر…');
      searchEl.setAttribute('aria-label', label('Search commands', 'بحث في الأوامر'));
    }
    const needle = String(searchEl?.value || '').trim().toLowerCase().replace(/^\//, '');
    listEl.replaceChildren();
    for (const group of groupedCommands()) {
      const commands = group.commands.filter((command) =>
        !needle
        || command.name.includes(needle)
        || command.aliases.some((alias) => alias.includes(needle))
        || suggestionSummary(command, 'en').toLowerCase().includes(needle)
        || suggestionSummary(command, 'ar').includes(needle));
      if (!commands.length) continue;
      listEl.append(el('h3', 'commands-group-title', label(group.en, group.ar)));
      for (const command of commands) {
        const row = el('button', 'commands-row');
        row.type = 'button';
        row.append(
          el('span', 'commands-row-name', `/${command.name}`),
          el('span', 'commands-row-usage', command.usage),
          el('span', 'commands-row-summary', suggestionSummary(command, getLanguage()))
        );
        row.addEventListener('click', () => {
          dialog.close();
          pick(command);
        });
        listEl.append(row);
      }
    }
    if (!listEl.children.length) {
      listEl.append(el('p', 'muted', label('No command matches your search.', 'لا يوجد أمر مطابق لبحثك.')));
    }
  }

  function pick(command) {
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
