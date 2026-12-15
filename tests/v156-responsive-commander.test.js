import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { COMMAND_SUGGESTIONS, suggestCommands, handleLocalCommand } from '../public/js/chat-commands.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

/* ---------------- Responsive layer (every screen) ---------------- */

test('v15.6 responsive layer guards overflow and scales fluidly', async () => {
  const css = await read('public/css/mobile.css');
  assert.match(css, /overflow-x:\s*hidden/, 'html never scrolls sideways');
  assert.match(css, /overflow-x:\s*clip/, 'modern browsers use clip');
  assert.match(css, /clamp\(2rem,\s*5\.4vw,\s*4rem\)/, 'hero heading is fluid');
  assert.match(css, /clamp\(1\.55rem,\s*3\.6vw,\s*2\.6rem\)/, 'section headings are fluid');
  assert.match(css, /img,\s*video,\s*iframe,\s*canvas\s*\{\s*max-width:\s*100%/, 'media never overflows');
});

test('v15.6 touch targets, small phones, short landscape and wide monitors are covered', async () => {
  const css = await read('public/css/mobile.css');
  assert.match(css, /@media \(pointer: coarse\)/, 'coarse-pointer rules exist');
  assert.match(css, /\.icon-button\s*\{\s*min-width:\s*44px;\s*min-height:\s*44px/, '44px touch targets');
  assert.match(css, /font-size:\s*max\(16px,\s*1rem\)/, 'inputs stop iOS focus zoom');
  assert.match(css, /@media \(max-width: 380px\)/, 'very small phones');
  assert.match(css, /@media \(max-height: 540px\) and \(orientation: landscape\)/, 'short landscape');
  assert.match(css, /@media \(min-width: 1800px\)/, 'very wide monitors');
  assert.match(css, /max-height:\s*min\(54dvh,\s*340px\)/, 'autocomplete menu fits small screens');
  assert.match(css, /:focus-visible/, 'visible keyboard focus');
});

test('v15.6 server page viewport matches room and landing', async () => {
  const server = await read('public/server.html');
  assert.match(server, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"/);
});

/* ---------------- Hush Commander rename ---------------- */

test('v15.6 every entry point is named Hush Commander', async () => {
  for (const page of ['public/room.html', 'public/server.html']) {
    const html = await read(page);
    assert.match(html, /title="Hush Commander"/, `${page} button title`);
    assert.match(html, /aria-label="Hush Commander"/, `${page} button/menu label`);
    assert.doesNotMatch(html, /aria-label="Commands"/, `${page} no longer says Commands`);
  }
  const menu = await read('public/js/command-menu.js');
  assert.match(menu, /label\('Hush Commander', 'قائد أوامر Hush'\)/, 'dialog title');
  assert.match(menu, /Hush Commander \(v15\.6/, 'file header');
  const autocomplete = await read('public/js/command-autocomplete.js');
  assert.match(autocomplete, /aria-label', 'Hush Commander'/, 'autocomplete label');
  const tour = await read('public/js/onboarding.js');
  assert.match(tour, /Hush Commander: no memorizing/, 'tour step renamed');
  assert.doesNotMatch(tour, /Commands without memorizing/, 'old tour title gone');
  const ar = await read('public/js/i18n/static-ar.js');
  assert.match(ar, /'Hush Commander': 'قائد أوامر Hush'/, 'static Arabic key exists');
});

test('v15.6 autocomplete shares the Commander argless list', async () => {
  const autocomplete = await read('public/js/command-autocomplete.js');
  assert.match(autocomplete, /import \{ ARGLESS_COMMANDS \} from '\.\/command-menu\.js'/, 'single source of truth');
  assert.match(autocomplete, /const ARGLESS = ARGLESS_COMMANDS/, 'no second hand-kept list');
  assert.doesNotMatch(autocomplete, /new Set\(\['help', 'flip', 'time', 'ping'/, 'narrow 10-item list removed');
});

/* ---------------- Hush Commander features ---------------- */

test('v15.6 Commander has ranked search, filter chips, recents and keyboard control', async () => {
  const menu = await read('public/js/command-menu.js');
  assert.match(menu, /function commandScore/, 'ranked scoring');
  assert.match(menu, /isSubsequence/, 'fuzzy letter matching');
  assert.match(menu, /commands-filters/, 'group filter chips');
  assert.match(menu, /RECENT_KEY = 'hush:commander:recent:v1'/, 'recently used storage');
  assert.match(menu, /Recently used/, 'recents group');
  assert.match(menu, /Runs instantly/, 'instant badge');
  assert.match(menu, /Needs text after it/, 'needs-text badge');
  assert.match(menu, /ArrowDown/, 'arrow-key navigation');
  assert.match(menu, /'Home'/, 'Home key support');
  assert.match(menu, /'End'/, 'End key support');
  assert.match(menu, /aria-activedescendant/, 'combobox accessibility');
});

test('v15.6 /commander alias exists in both catalogs and runs locally', async () => {
  const client = COMMAND_SUGGESTIONS.find((command) => command.name === 'help');
  assert.deepEqual(client.aliases, ['commands', 'commander']);
  const serverCatalog = await read('src/commands.js');
  assert.match(serverCatalog, /name: 'help', aliases: \['commands', 'commander'\]/, 'server catalog in sync');

  const local = handleLocalCommand({ text: '/commander', scope: 'room', lang: 'en', localOnly: true });
  assert.equal(local.handled, true);
  assert.match(local.notice, /Hush Commander/, 'local help uses the new name');
  const legacy = handleLocalCommand({ text: '/commands', scope: 'room', lang: 'en', localOnly: true });
  assert.equal(legacy.handled, true, 'old /commands alias still works');
});

test('v15.6 suggestions are ranked and forgiving', () => {
  assert.equal(COMMAND_SUGGESTIONS.length, 42, 'catalog grew by /requestkey in v15.19');
  assert.equal(suggestCommands('com')[0].name, 'help', '/com finds commander/commands first');
  assert.ok(suggestCommands('hlp').some((command) => command.name === 'help'), 'fuzzy hlp finds help');
  assert.equal(suggestCommands('')[0].name, 'help', 'empty prefix keeps catalog order');
  assert.deepEqual(suggestCommands('zzzz'), [], 'nonsense finds nothing');
});

/* ---------------- Version ---------------- */

test('v15.6 version is 15.22.0 in package, constants and changelog', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '15.22.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.22\.0'/);
  const changelog = JSON.parse(await read('public/changelog.json'));
  assert.equal(changelog.version, '15.22.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.22\.0:/, 'newest changelog entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.22\.0:/, 'Arabic title matches');
  assert.ok(changelog.entries.some((e) => /v15\.17/.test(e.titleEn)), 'v15.17 entry retained below');
  assert.ok(changelog.entries.some((e) => /v15\.8/.test(e.titleEn)), 'v15.8 entry retained below');
});
