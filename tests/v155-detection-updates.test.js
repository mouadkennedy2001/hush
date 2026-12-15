import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectDesktopOs, pickDesktopAsset } from '../public/js/desktop-download.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

/* ---------------- Improved app detection ---------------- */

test('v15.5 detection retries on first interaction after silent probe fails', async () => {
  const prompt = await read('public/js/app-prompt.js');
  assert.match(prompt, /export function armInteractionRetry/);
  assert.match(prompt, /pointerdown/, 'first pointer interaction re-arms the probe');
  assert.match(prompt, /keydown/, 'first key interaction re-arms the probe');
  assert.match(prompt, /armInteractionRetry\(deepLink, \(\) => showBanner\(deepLink\)\)/, 'failed silent probe arms the retry');
  assert.match(prompt, /rememberInstalled\(\)/, 'successful detection is remembered');
});

/* ---------------- Desktop download button ---------------- */

test('v15.5 every page has a Download app button wired to the smart resolver', async () => {
  for (const page of ['public/index.html', 'public/room.html', 'public/server.html']) {
    const html = await read(page);
    assert.match(html, /data-desktop-download/, `${page} has the button`);
    assert.match(html, /Download app|Download desktop app/, `${page} labels the button`);
  }
  const landing = await read('public/js/landing.js');
  const room = await read('public/js/room.js');
  const server = await read('public/js/server.js');
  for (const js of [landing, room, server]) {
    assert.match(js, /desktop-download\.js/);
    assert.match(js, /initDesktopDownload\(\)/);
    assert.match(js, /initAppUpdate\(\)/);
  }
  const ar = await read('public/js/i18n/static-ar.js');
  assert.match(ar, /'Download app':/);
  assert.match(ar, /'Download desktop app':/);
});

test('v15.5 smart resolver picks the installer for the visitor OS', () => {
  assert.equal(detectDesktopOs({ platform: 'Win32' }), 'windows');
  assert.equal(detectDesktopOs({ platform: 'MacIntel' }), 'macos');
  assert.equal(detectDesktopOs({ platform: 'Linux x86_64' }), 'linux');

  const assets = [
    { name: 'Hush_15.5.0_x64-setup.exe', browser_download_url: 'https://x/setup.exe' },
    { name: 'Hush_15.5.0_x64_en-US.msi', browser_download_url: 'https://x/app.msi' },
    { name: 'Hush_15.5.0_aarch64.dmg', browser_download_url: 'https://x/app.dmg' },
    { name: 'Hush_15.5.0_amd64.deb', browser_download_url: 'https://x/app.deb' },
    { name: 'Hush_15.5.0_amd64.AppImage', browser_download_url: 'https://x/app.AppImage' },
    { name: 'linuxdeploy-x86_64.AppImage', browser_download_url: 'https://x/helper' }
  ];
  assert.equal(pickDesktopAsset(assets, 'windows').name, 'Hush_15.5.0_x64-setup.exe');
  assert.equal(pickDesktopAsset(assets, 'macos').name, 'Hush_15.5.0_aarch64.dmg');
  assert.equal(pickDesktopAsset(assets, 'linux').name, 'Hush_15.5.0_amd64.deb');

  const download = assets;
  assert.ok(download.every((a) => a.name.startsWith('Hush_') || a.name.startsWith('linuxdeploy')));
});

/* ---------------- Auto-update ---------------- */

test('v15.5 Rust shell checks, downloads and launches updates; tray + autostart + notify wired', async () => {
  const lib = await read('desktop/src-tauri/src/lib.rs');
  assert.match(lib, /fn check_for_update\(/, 'update check command');
  assert.match(lib, /fn download_update\(/, 'installer download command');
  assert.match(lib, /fn launch_installer\(/, 'installer launch command');
  assert.match(lib, /fn notify_message\(/, 'native notification command');
  assert.match(lib, /fn get_autostart\(/, 'autostart read command');
  assert.match(lib, /fn set_autostart\(/, 'autostart write command');
  assert.match(lib, /hush:update-available/, 'startup check emits the banner event');
  assert.match(lib, /CloseRequested/, 'close hides to tray');
  assert.match(lib, /TrayIconBuilder/, 'system tray icon');
  assert.match(lib, /is_newer_version/, 'version comparison');
  assert.match(lib, /CARGO_PKG_VERSION/, 'compares against the running build');

  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.23\.0"/);
  assert.match(cargo, /tray-icon/, 'tray feature enabled');
  assert.match(cargo, /tauri-plugin-autostart/, 'autostart plugin');
  assert.match(cargo, /tauri-plugin-notification/, 'notification plugin');

  const caps = JSON.parse(await read('desktop/src-tauri/capabilities/default.json'));
  assert.ok(caps.permissions.includes('notification:default'));
  assert.ok(caps.permissions.includes('autostart:default'));
});

test('v15.5 web update banner listens for hush:update-available and falls back to Releases', async () => {
  const update = await read('public/js/app-update.js');
  assert.match(update, /export function initAppUpdate/);
  assert.match(update, /hush:update-available/);
  // v15.9: the web banner now calls the single install_update command
  // (check+download+launch in Rust) instead of chaining download/launch.
  assert.match(update, /install_update/);
  assert.match(update, /__TAURI_INTERNALS__/, 'bridge fallback present');
  assert.match(update, /releases\/latest/, 'fallback opens the releases page');
  assert.match(update, /Update now/);
});

test('v15.5 start page has manual update check and autostart toggle; desktop=1 on every path', async () => {
  const html = await read('desktop/src/index.html');
  assert.match(html, /id="update-check-btn"/);
  assert.match(html, /id="update-now-btn"/);
  assert.match(html, /id="autostart-toggle"/);
  const main = await read('desktop/src/main.js');
  assert.match(main, /check_for_update/);
  // v15.9 one-shot update command (was download_update + launch_installer).
  assert.match(main, /install_update/);
  assert.match(main, /set_autostart/);
  assert.match(main, /desktop=1/);
  // the old /r|/s-only restriction is gone
  assert.doesNotMatch(main, /\/\^\\\/\(r\|s\)\\\//);
});

/* ---------------- Native mention notifications ---------------- */

test('v15.5 room and server mentions prefer native desktop notifications', async () => {
  const room = await read('public/js/room.js');
  assert.match(room, /notify_message/);
  const server = await read('public/js/server.js');
  assert.match(server, /notify_message/);
});

/* ---------------- Release asset globs ---------------- */

test('v15.5 release workflows attach only Hush_* installers per bundle folder', async () => {
  for (const wf of ['.github/workflows/desktop.yml', '.github/workflows/desktop-ci.yml']) {
    const text = await read(wf);
    assert.match(text, /bundle\/nsis\/Hush_\*\.exe/);
    assert.match(text, /bundle\/msi\/Hush_\*\.msi/);
    assert.match(text, /bundle\/dmg\/Hush_\*\.dmg/);
    assert.match(text, /bundle\/deb\/Hush_\*\.deb/);
    assert.match(text, /bundle\/appimage\/Hush_\*\.AppImage/);
    assert.doesNotMatch(text, /bundle\/\*\*\//, 'no recursive bundle glob that scoops helper files');
  }
});

/* ---------------- Version ---------------- */

test('v15.5 version is 15.23.0 in package, constants, changelog and desktop config', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '15.23.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.23\.0'/);
  const changelog = JSON.parse(await read('public/changelog.json'));
  assert.equal(changelog.version, '15.23.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.23\.0:/);
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.ok(changelog.entries.some((e) => /^v15\.6: fully responsive/.test(e.titleEn)), 'v15.6 entry still present below v15.7');
  assert.ok(changelog.entries.some((e) => /^v15\.5: smarter/.test(e.titleEn)), 'v15.5 entry still present below v15.7');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  const conf = JSON.parse(await read('desktop/src-tauri/tauri.conf.json'));
  assert.equal(conf.version, '15.23.0');
});
