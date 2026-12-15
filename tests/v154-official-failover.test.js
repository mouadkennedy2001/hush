import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OFFICIAL_HOST_PAIR } from '../public/js/server-failover.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

const RENDER = 'https://hush-u0w6.onrender.com';
const VERCEL = 'https://hush-five-chi.vercel.app';

/* ---------------- Official mirror pair ---------------- */

test('v15.4 official hosts mirror each other', () => {
  assert.equal(OFFICIAL_HOST_PAIR['hush-u0w6.onrender.com'], VERCEL);
  assert.equal(OFFICIAL_HOST_PAIR['hush-five-chi.vercel.app'], RENDER);
});

/* ---------------- Desktop startup failover ---------------- */

test('v15.4 desktop start page fails over Render -> Vercel -> localhost via HTTP probe', async () => {
  const main = await read('desktop/src/main.js');
  const renderAt = main.indexOf(RENDER);
  const vercelAt = main.indexOf(VERCEL);
  assert.ok(renderAt > -1 && vercelAt > renderAt, 'Render is listed before Vercel');
  assert.match(main, /probe_http/, 'uses the real HTTP health probe');
  assert.match(main, /OFFICIAL_SERVERS\.concat\(\[LOCAL_SERVER\]\)/, 'localhost is only the last resort');
  assert.match(main, /desktop=1/, 'marks in-app URLs so the web banner stays hidden');
});

test('v15.4 Rust shell exposes probe_http and ships ureq + version 15.19.0', async () => {
  const lib = await read('desktop/src-tauri/src/lib.rs');
  assert.match(lib, /fn probe_http\(url: String\) -> bool/);
  assert.match(lib, /probe_http/);
  assert.match(lib, /api\/health/);
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /ureq = \{ version = "2", features = \["tls"\] \}/);
  assert.match(cargo, /version = "15\.19\.0"/);
  const conf = JSON.parse(await read('desktop/src-tauri/tauri.conf.json'));
  assert.equal(conf.version, '15.19.0');
});

/* ---------------- Web failover + app prompt ---------------- */

test('v15.4 web failover checks /api/health JSON and keeps loop guard', async () => {
  const failover = await read('public/js/server-failover.js');
  assert.match(failover, /\/api\/health/);
  assert.match(failover, /data\.ok === true/, 'only a real JSON health payload counts as healthy');
  assert.match(failover, /GUARD_KEY/, 'redirect loop guard present');
  assert.match(failover, /location\.pathname \+ window\.location\.search \+ window\.location\.hash/, 'same path/query/hash preserved');
});

test('v15.4 app prompt detects hush:// hand-off and offers website/app choice', async () => {
  const prompt = await read('public/js/app-prompt.js');
  assert.match(prompt, /export function initAppPrompt/);
  assert.match(prompt, /export function inDesktopApp/);
  assert.match(prompt, /a\[href\^="hush:\/\/"\]/, 'watches hush:// link clicks as a detection signal');
  assert.match(prompt, /hush:appInstalledAt/, 'remembers a detected install');
  assert.match(prompt, /Continue in website/, 'offers staying on the website');
  assert.match(prompt, /Open in desktop app/, 'offers opening in the app');
  assert.match(prompt, /releases\/latest/, 'links to downloads when the app is missing');
  const css = await read('public/css/base.css');
  assert.match(css, /\.app-prompt \{/, 'banner is styled');
});

test('v15.4 room/server/landing pages wire failover (and prompt on conversations)', async () => {
  const room = await read('public/js/room.js');
  assert.match(room, /server-failover\.js/);
  assert.match(room, /initAppPrompt\(/);
  const server = await read('public/js/server.js');
  assert.match(server, /server-failover\.js/);
  assert.match(server, /initAppPrompt\(/);
  const landing = await read('public/js/landing.js');
  assert.match(landing, /initServerFailover\(\)/);
});

/* ---------------- Release workflows ---------------- */

test('v15.4 release workflow publishes installers on v* tags; CI builds artifacts', async () => {
  const release = await read('.github/workflows/desktop.yml');
  assert.match(release, /tags: \['v\*'\]/);
  assert.match(release, /action-gh-release/);
  const ci = await read('.github/workflows/desktop-ci.yml');
  assert.match(ci, /branches: \[main\]/);
  assert.match(ci, /upload-artifact/);
});
