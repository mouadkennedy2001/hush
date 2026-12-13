/**
 * Slash-command autocomplete for the room/server composers (v15.3).
 *
 * While the composer holds only `/prefix` (no space yet), a menu lists the
 * matching commands from chat-commands.js. Arrow keys + Enter/Tab (or a
 * click) complete the command name; commands that take an argument get a
 * trailing space so typing can continue immediately.
 *
 * The keydown handler is attached to the composer <form> in the CAPTURE
 * phase: when the menu is open and Enter/Tab picks a completion, the event
 * is stopped before it can reach the input and trigger a send.
 */

import { suggestCommands, suggestionSummary } from './chat-commands.js';
import { ARGLESS_COMMANDS } from './command-menu.js';

/* One shared "runs instantly" list (v15.6): the autocomplete and Hush
   Commander must never disagree about which commands need an argument. */
const ARGLESS = ARGLESS_COMMANDS;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function attachCommandAutocomplete({ input, menu = null, getLang = () => 'en' } = {}) {
  if (!input) return { close() {}, refresh() {}, isOpen: () => false };
  const form = input.closest('form') || input.parentElement;
  if (form) form.classList.add('command-anchor');

  let menuEl = menu;
  if (!menuEl) {
    menuEl = el('div', 'command-menu');
    menuEl.id = 'command-menu';
    if (form) form.prepend(menuEl);
    else input.before(menuEl);
  }
  menuEl.classList.add('command-menu');
  menuEl.hidden = true;
  menuEl.setAttribute('role', 'listbox');
  menuEl.setAttribute('aria-label', 'Hush Commander');

  let items = [];
  let activeIndex = 0;
  let open = false;

  function close() {
    open = false;
    items = [];
    menuEl.hidden = true;
    menuEl.replaceChildren();
  }

  function render() {
    menuEl.replaceChildren();
    items.forEach((command, index) => {
      const item = el('button', 'command-menu-item', '');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', index === activeIndex ? 'true' : 'false');
      item.classList.toggle('is-active', index === activeIndex);
      item.dataset.commandName = command.name;
      const name = el('span', 'command-menu-name', `/${command.name}`);
      const usage = el('span', 'command-menu-usage', command.usage);
      const summary = el('span', 'command-menu-summary', suggestionSummary(command, getLang()));
      item.append(name, usage, summary);
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        activeIndex = index;
        pick(command);
      });
      item.addEventListener('mouseenter', () => {
        if (activeIndex !== index) {
          activeIndex = index;
          render();
        }
      });
      menuEl.append(item);
    });
    menuEl.hidden = items.length === 0;
    open = items.length > 0;
  }

  function refresh() {
    const value = input.value || '';
    const match = value.match(/^\/([a-z0-9]*)$/i);
    if (!match) {
      close();
      return;
    }
    items = suggestCommands(match[1]);
    if (activeIndex >= items.length) activeIndex = 0;
    render();
  }

  function pick(command = items[activeIndex]) {
    if (!command) return false;
    input.value = ARGLESS.has(command.name) ? `/${command.name}` : `/${command.name} `;
    close();
    input.focus();
    try {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    } catch { /* ignore */ }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (typeof input.__hushAutosize === 'function') {
      try { input.__hushAutosize(); } catch { /* ignore */ }
    }
    return true;
  }

  input.addEventListener('input', refresh);
  input.addEventListener('focus', refresh);
  input.addEventListener('blur', () => {
    // Clicks inside the menu use mousedown (preventDefault), so a plain
    // delayed close is enough for keyboard users tabbing away.
    setTimeout(() => close(), 120);
  });

  if (form) {
    form.addEventListener('keydown', (event) => {
      if (!open) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        activeIndex = (activeIndex + delta + items.length) % items.length;
        render();
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        pick();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }, true);
  }

  return {
    close,
    refresh,
    pickActive: () => pick(),
    isOpen: () => open
  };
}

export default attachCommandAutocomplete;
