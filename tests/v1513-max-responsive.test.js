import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

// The v15.13 layer is appended at the end of mobile.css; slice from its
// banner so assertions pin the NEW rules, not older look-alikes.
async function v1513Layer() {
  const css = await read('public/css/mobile.css');
  const at = css.indexOf('v15.13 layer');
  assert.ok(at > 0, 'v15.13 layer banner exists at the end of mobile.css');
  return css.slice(at);
}

test('v15.13 top bar is one compact 52px row that never wraps', async () => {
  const layer = await v1513Layer();
  assert.match(layer, /\.room-bar \{[^}]*flex-wrap: nowrap/, 'bar never wraps to a second row');
  assert.match(layer, /\.room-bar \{[^}]*min-height: calc\(52px \+ env\(safe-area-inset-top/, 'bar is 52px + safe area');
  assert.match(layer, /\.room-bar \.btn-sm \{ min-height: 34px; padding: 7px 12px/, 'header buttons compact to 34px');
  assert.match(layer, /\.room-status \{ min-width: 0; \}/, 'status can shrink instead of pushing buttons out');
});

test('v15.13 header folds progressively 1560/1280/1100/820/560 into the overflow menu', async () => {
  const layer = await v1513Layer();
  // 1560: icon-only first
  assert.match(layer, /@media \(max-width: 1560px\) \{[^@]*\[data-open-bug-report\] \.bar-action-label/);
  assert.match(layer, /\[data-theme-label\][\s\S]{0,120}display: none/, 'theme/lang labels icon-only at 1560');
  // 1280: Log/Libraries fold into the ⋯ menu, which becomes available
  assert.match(layer, /@media \(max-width: 1280px\) \{[^@]*\[data-open-log\]/);
  assert.match(layer, /\[data-open-libraries-log\] \{ display: none !important; \}/, 'libraries folds at 1280');
  assert.match(layer, /\.bar-menu-btn \{[^}]*display: inline-flex/, 'overflow button appears at 1280');
  assert.match(layer, /\.bar-menu \{[^}]*position: fixed/, 'overflow panel styled at 1280');
  assert.match(layer, /\.bar-menu-item \{/, 'menu items styled at 1280 (anchors included)');
  assert.match(layer, /text-decoration: none/, 'anchor menu items lose link underline');
  // 1100: bug/feature/Designer fold
  assert.match(layer, /@media \(max-width: 1100px\) \{[^@]*\[data-open-bug-report\]/);
  assert.match(layer, /\.room-bar a\[href="\/designer"\] \{ display: none !important; \}/, 'designer folds at 1100');
  // 820: invite/download/store fold, Leave icon-only
  assert.match(layer, /@media \(max-width: 820px\) \{[\s\S]{0,300}#invite-btn/);
  assert.match(layer, /\[data-desktop-download\][\s\S]{0,160}display: none !important/, 'download folds at 820');
  assert.match(layer, /#leave-btn-top \.bar-action-label/, 'leave goes icon-only at 820');
  // 560: wordmark hides
  assert.match(layer, /@media \(max-width: 560px\) \{[\s\S]{0,400}\.brand-sm span \{ display: none; \}/, 'brand wordmark hides at 560');
});

test('v15.13 folded room actions stay reachable in the ⋯ menu', async () => {
  const roomHtml = await read('public/room.html');
  const roomJs = await read('public/js/room.js');
  assert.match(roomHtml, /data-bar-action="store"[^>]*href="\/store"|href="\/store"[^>]*data-bar-action="store"/, 'room menu has a Store link item');
  assert.match(roomHtml, /href="\/designer"[^>]*data-bar-action="designer"|data-bar-action="designer"[^>]*href="\/designer"/, 'room menu has a Designer link item');
  assert.match(roomHtml, /<button class="bar-menu-item"[^>]*data-bar-action="download">/, 'room menu has a Download app item');
  assert.match(roomJs, /case 'download':[\s\S]{0,80}\[data-desktop-download\]/, 'download menu item re-triggers the header download button');
  assert.match(roomJs, /store: 'control\.store'/, 'room menu labels cover store');
  assert.match(roomJs, /download: 'control\.downloadDesktop'/, 'room menu labels cover download');
});

test('v15.13 server gets its own ⋯ menu wired like the room page', async () => {
  const serverHtml = await read('public/server.html');
  const serverJs = await read('public/js/server.js');
  assert.match(serverHtml, /id="server-bar-menu-btn"/, 'server header has the overflow button');
  assert.match(serverHtml, /id="server-bar-menu" hidden/, 'server overflow menu exists and starts hidden');
  for (const action of ['invite', 'libraries', 'bug', 'feature', 'theme', 'language']) {
    assert.match(serverHtml, new RegExp(`data-bar-action="${action}"`), `server menu has a ${action} item`);
  }
  assert.match(serverHtml, /href="\/store"[^>]*data-bar-action="store"|data-bar-action="store"[^>]*href="\/store"/, 'server menu has a Store link');
  assert.match(serverHtml, /href="\/designer"[^>]*data-bar-action="designer"|data-bar-action="designer"[^>]*href="\/designer"/, 'server menu has a Designer link');
  assert.match(serverHtml, /<symbol id="i-more"/, 'server sprite gained the ⋯ icon');
  assert.match(serverJs, /function bindServerBarMenu\(\)/, 'server.js binds the overflow menu');
  assert.match(serverJs, /case 'libraries':[\s\S]{0,80}\[data-open-libraries-log\]/, 'server menu re-triggers real header controls');
  assert.match(serverJs, /try \{ bindServerBarMenu\(\); \} catch/, 'menu init guarded so it can never abort page wiring');
});

test('v15.13 server channels become a drawer at <=1100px like members', async () => {
  const layer = await v1513Layer();
  const at1100 = layer.slice(layer.indexOf('Server: channels join members as a drawer'));
  assert.match(at1100, /\.server-main \{ grid-template-columns: minmax\(0, 1fr\); \}/, 'stage takes the full row at 1100');
  assert.match(at1100, /\.server-channels \{[^}]*position: fixed/, 'channels drawer is fixed at 1100');
  assert.match(at1100, /\.server-channels\.is-drawer-open \{[^}]*transform: translateX\(0\)/, 'channels drawer opens with the class');
  assert.match(at1100, /\.server-mobile-channels-toggle \{ display: inline-flex/, 'channels toggle visible at 1100');
  assert.match(at1100, /inset-block-start: calc\(52px \+ env\(safe-area-inset-top/, 'drawers/scrim align to the 52px bar');

  const serverJs = await read('public/js/server.js');
  assert.match(serverJs, /const channelsOpen = state\.serverDrawer === 'channels' && isNarrow;/, 'channels drawer logic unified on the 1100px breakpoint');
  assert.match(serverJs, /toggleAttribute\('inert', isNarrow && !channelsOpen\)/, 'closed channels drawer is inert at tablet width');
});

test('v15.13 docked panels narrow before drawers/stacking take over', async () => {
  const layer = await v1513Layer();
  assert.match(layer, /@media \(min-width: 961px\) and \(max-width: 1400px\) \{[^@]*\.room-main \{ grid-template-columns: minmax\(0, 1fr\) 324px;/, 'room panel 324px at <=1400');
  assert.match(layer, /@media \(min-width: 961px\) and \(max-width: 1200px\) \{[^@]*\.room-main \{ grid-template-columns: minmax\(0, 1fr\) 288px;/, 'room panel 288px at <=1200');
  assert.match(layer, /212px minmax\(0, 1fr\) 176px/, 'server columns narrow at <=1400');
  assert.match(layer, /200px minmax\(0, 1fr\) 168px/, 'server columns narrow further at <=1200');
  assert.match(layer, /\.control \{ min-width: 56px/, 'voice controls compact at <=1400');
  assert.match(layer, /\.control \{ min-width: 50px/, 'voice controls compact further at <=1200');
});

test('v15.13 tiles are capped by available height, not width alone', async () => {
  const layer = await v1513Layer();
  assert.match(layer, /\.tile \{ max-height: max\(180px, calc\(100dvh - 320px\)/, 'tile height budget from viewport height with a floor');
  assert.match(layer, /max-width: max\(280px, calc\(\(100dvh - 340px\) \* 1\.6\)\)/, 'single/pair tile width derived from the height budget');
});

test('v15.13 landing More fold extends to tablets (1024px)', async () => {
  const navMore = await read('public/js/nav-more.js');
  assert.match(navMore, /const MOBILE_QUERY = '\(max-width: 1024px\)';/, 'JS breakpoint widened to 1024');
  const layer = await v1513Layer();
  assert.match(layer, /@media \(max-width: 1024px\) \{[\s\S]{0,600}\.nav-more-btn \{[^}]*display: inline-flex/, 'More button styled up to 1024');
  assert.match(layer, /\.site-nav:not\(\.is-more-open\) \.nav-utility \[data-nav-more-skip\] \{ display: none !important; \}/, 'skipped actions fold up to 1024');
  assert.match(layer, /\.site-nav\.is-more-open \.nav-utility \{[^}]*flex: 1 1 100%/, 'expanded panel takes a full row');
});

test('v15.13 i18n keys exist for the new menu entries', async () => {
  const { ui } = await import('../public/js/i18n/ui.js');
  assert.deepEqual(ui['control.store'], ['Hush Store', 'متجر Hush']);
  assert.deepEqual(ui['control.designer'], ['Designer', 'المصمم']);
  assert.deepEqual(ui['control.downloadDesktop'], ['Download app', 'تنزيل التطبيق']);
});

test('v15.13 version pins: 15.18.0 everywhere, responsive 1.3.0 under admin 1.0.0 on top of the libraries log', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.18.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.18\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.18.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.18\.0:/, 'v15.14.1 entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.18\.0:/, 'Arabic title matches');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries.some((e) => /^v15\.12\.1:/.test(e.titleEn)), 'v15.12.1 hotfix retained below');
  assert.ok(changelog.entries.some((e) => /^v15\.11:/.test(e.titleEn)), 'v15.11 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.18.0');
  // v15.16.0 put admin 1.0.0 + responsive 1.3.0 on top; responsive 1.2.1,
  // accounts 1.1.0 and responsive 1.2.0 are retained below them.
  assert.equal(libs.entries[1].library, 'admin');
  assert.equal(libs.entries[1].version, '1.1.0');
  assert.equal(libs.entries[2].library, 'responsive');
  assert.equal(libs.entries[2].version, '1.4.0');
  assert.equal(libs.entries[4].library, 'responsive');
  assert.equal(libs.entries[4].version, '1.3.0');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.1.0'), 'accounts 1.1.0 retained below');
  assert.equal(libs.entries[4].pointsEn.length, libs.entries[4].pointsAr.length);
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.0'), 'responsive 1.2.0 retained below');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.0.1'), 'accounts 1.0.1 retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.18\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.18.0');
});
