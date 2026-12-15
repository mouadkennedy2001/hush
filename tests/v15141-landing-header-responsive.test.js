import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

// The v15.14.1 layer is appended at the end of mobile.css; slice from its
// banner so assertions pin the NEW rules, not older look-alikes.
async function v15141Layer() {
  const css = await read('public/css/mobile.css');
  const at = css.indexOf('v15.14.1 layer');
  assert.ok(at > 0, 'v15.14.1 layer banner exists at the end of mobile.css');
  return css.slice(at);
}

test('v15.14.1 text-bearing header buttons size to content instead of the fixed 38px icon box', async () => {
  const layer = await v15141Layer();
  assert.match(layer, /\.nav-utility \.btn-sm \{[^}]*width: auto;/, 'btn-sm no longer pinned to 38px');
  assert.match(layer, /\.nav-utility \.btn-sm \{[^}]*min-height: 44px;/, '44px touch target kept');
  assert.match(layer, /\.nav-utility \.btn-sm \{[^}]*padding-inline: 12px;/, 'label breathing room restored');
  // The conflicting rule this layer overrides still lives in landing.css;
  // mobile.css must load after it for the override to win at equal specificity.
  const landing = await read('public/css/landing.css');
  assert.match(landing, /\.nav-utility \.btn-sm \{[^}]*width: 38px;/, 'landing 38px rule is the known conflict');
  const index = await read('public/index.html');
  assert.ok(index.indexOf('/css/mobile.css') > index.indexOf('/css/landing.css'), 'mobile.css loads after landing.css');
});

test('v15.14.1 Store goes truly icon-only on phones and regains its label in the More panel', async () => {
  const layer = await v15141Layer();
  assert.match(layer, /\.nav-utility a\[href="\/store"\] \{[^}]*width: 44px;/, 'store fixed 44px icon box');
  assert.match(layer, /\.nav-utility a\[href="\/store"\] > span \{[^}]*position: absolute;/, 'store label visually hidden');
  assert.match(layer, /\.nav-utility a\[href="\/store"\] > span \{[^}]*clip-path: inset\(50%\);/, 'store label clipped like other icon-only labels');
  assert.match(layer, /\.site-nav\.is-more-open \.nav-utility a\[href="\/store"\] \{[^}]*width: auto;/, 'panel restores store width');
  assert.match(layer, /\.site-nav\.is-more-open \.nav-utility a\[href="\/store"\] > span \{[^}]*position: static;/, 'panel restores store label');
});

test('v15.14.1 header labels clip/ellipsize inside their button instead of painting over neighbours', async () => {
  const layer = await v15141Layer();
  assert.match(layer, /\.site-nav \.nav-utility \.btn,\s*\n\.site-nav \.nav-core \.btn \{[^}]*overflow: hidden;/, 'buttons clip overflow');
  assert.match(layer, /\.site-nav \.nav-utility \.btn > span,\s*\n\.site-nav \.nav-core \.btn > span \{[^}]*text-overflow: ellipsis;/, 'labels ellipsize');
  assert.match(layer, /\.site-nav \.nav-utility > \*,\s*\n\.site-nav \.nav-core > \* \{ min-width: 0; \}/, 'flex children may shrink');
  assert.match(layer, /\.nav-utility \.ping-badge \{[^}]*flex: none;/, 'ping badge never squeezed');
  assert.match(layer, /\.nav-utility \.ping-badge \{[^}]*white-space: nowrap;/, 'ping badge single line at <=680px');
});

test('v15.14.1 utility rows wrap cleanly at every folded width', async () => {
  const layer = await v15141Layer();
  const at1024 = layer.slice(layer.indexOf('@media (max-width: 1024px)'));
  assert.match(at1024, /\.nav-utility \{ flex-wrap: wrap; \}/, 'utility wraps up to 1024px');
  // Expanded panel: restored labels need auto width at tablet widths too,
  // where landing.css pins the icon buttons to 36px (<=1560px block).
  assert.match(at1024, /\.site-nav\.is-more-open \.nav-utility \.btn-sm,\s*\n\s*\.site-nav\.is-more-open \.nav-utility \.nav-support \{[^}]*width: auto;/, 'expanded panel buttons auto-size');
  assert.match(at1024, /\.site-nav\.is-more-open \.nav-utility \.nav-support span \{[^}]*position: static;/, 'support label restored in panel');
});

test('v15.14.1 account button anchors into .nav-core so it never drops onto its own stretched grid row', async () => {
  const accounts = await read('public/js/accounts.js');
  // A selector LIST returns the first match in document order, so the old
  // '.nav-core, .nav-actions' matched the .nav-actions ancestor on landing.
  assert.match(accounts, /document\.querySelector\('\.nav-core'\)\s*\n\s*\|\| document\.querySelector\('\.nav-actions'\)/, 'nav-core queried explicitly before nav-actions');
  assert.doesNotMatch(accounts, /querySelector\('\.nav-core,/, 'no selector-list anchor remains');

  const layer = await v15141Layer();
  assert.match(layer, /\.nav-inner \{ grid-template-columns: minmax\(0, auto\) minmax\(0, 1fr\); \}/, 'core track can shrink-wrap a wrapped core');
  assert.match(layer, /\.nav-core \{ flex-wrap: wrap; \}/, 'core wraps instead of overflowing');
  assert.match(layer, /\.nav-core \.account-btn \{ min-height: 44px;/, 'account keeps a 44px touch target in the core row');
});

test('v15.14.1 version pins: 15.19.0 everywhere, responsive 1.3.0 under admin 1.0.0 on top of the libraries log', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.19.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.19\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.19.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.19\.0:/, 'v15.14.1 entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.19\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.19.0');
  assert.equal(libs.entries[2].library, 'admin');
  assert.equal(libs.entries[2].version, '1.1.0');
  assert.equal(libs.entries[3].library, 'responsive');
  assert.equal(libs.entries[3].version, '1.4.0');
  assert.equal(libs.entries[5].library, 'responsive');
  assert.equal(libs.entries[5].version, '1.3.0');
  assert.equal(libs.entries[5].pointsEn.length, libs.entries[5].pointsAr.length);
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.1.0'), 'accounts 1.1.0 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.0'), 'responsive 1.2.0 retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.19\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.19.0');
});
