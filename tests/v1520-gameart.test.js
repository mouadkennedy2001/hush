import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHushServer } from '../src/app.js';
import { cleanActivity, activityKey } from '../src/activity.js';
import {
  parseSteamAppIds,
  steamPlayersUrl,
  fetchSteamPlayerCounts,
  STEAM_MAX_APPIDS
} from '../src/steam.js';
import {
  normalizeGameName,
  cleanSteamAppId,
  steamHeaderUrl,
  steamCapsuleUrl,
  knownSteamAppId,
  lookupSteamAppId,
  resolveGameArt,
  formatPlayerCount,
  fetchPlayerCount
} from '../public/js/game-art.js';
import { cleanClientActivity } from '../public/js/activity.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');

/* ---------------- pure helpers ---------------- */

test('v15.20 normalizeGameName folds accents, punctuation and case', () => {
  assert.equal(normalizeGameName("Baldur's Gate 3"), 'baldurs gate 3');
  assert.equal(normalizeGameName('Counter-Strike 2'), 'counter strike 2');
  assert.equal(normalizeGameName('  POKÉMON  UNITE '), 'pokemon unite');
  assert.equal(normalizeGameName('EA Sports FC™ 26'), 'ea sports fc 26');
  assert.equal(normalizeGameName(''), '');
  assert.equal(normalizeGameName(null), '');
});

test('v15.20 appid cleaning accepts digits only (1-7) and builds CDN urls', () => {
  assert.equal(cleanSteamAppId('730'), '730');
  assert.equal(cleanSteamAppId(570), '570');
  assert.equal(cleanSteamAppId(' 440 '), '440');
  assert.equal(cleanSteamAppId('12x'), '');
  assert.equal(cleanSteamAppId('../730'), '');
  assert.equal(cleanSteamAppId('https://evil.example'), '');
  assert.equal(cleanSteamAppId('12345678'), '');
  assert.equal(cleanSteamAppId(''), '');
  assert.equal(steamHeaderUrl('730'), 'https://cdn.fastly.steamstatic.com/steam/apps/730/header.jpg');
  assert.equal(steamCapsuleUrl('730'), 'https://cdn.fastly.steamstatic.com/steam/apps/730/capsule_616x353.jpg');
  assert.equal(steamHeaderUrl('nope'), '');
  assert.equal(steamCapsuleUrl('../etc'), '');
});

test('v15.20 known titles resolve appids for detected and manual names', () => {
  assert.equal(knownSteamAppId('Counter-Strike 2'), '730');
  assert.equal(knownSteamAppId('cs2'), '730');
  assert.equal(knownSteamAppId('Grand Theft Auto V'), '271590');
  assert.equal(knownSteamAppId('GTA 5'), '271590');
  assert.equal(knownSteamAppId("Baldur's Gate 3"), '1086940');
  assert.equal(knownSteamAppId('PUBG: Battlegrounds'), '578080');
  assert.equal(knownSteamAppId('Valorant'), '', 'non-Steam titles stay unresolved');
  // An explicit activity.appid always wins over the name table.
  assert.equal(knownSteamAppId({ name: 'Valorant', appid: '999999' }), '999999');
  assert.equal(knownSteamAppId({ name: 'Rust', appid: 'bad!' }), '252490', 'invalid appid falls back to the name table');
});

test('v15.20 formatPlayerCount compacts thousands and millions', () => {
  assert.equal(formatPlayerCount(0), '0');
  assert.equal(formatPlayerCount(950), '950');
  assert.equal(formatPlayerCount(1000), '1K');
  assert.equal(formatPlayerCount(15400), '15.4K');
  assert.equal(formatPlayerCount(999949), '999.9K');
  assert.equal(formatPlayerCount(1_000_000), '1M');
  assert.equal(formatPlayerCount(1_250_000), '1.3M');
  assert.equal(formatPlayerCount(-5), '');
  assert.equal(formatPlayerCount('x'), '');
});

/* ---------------- store lookup (stubbed fetch) ---------------- */

function searchResponse(items) {
  return { ok: true, json: async () => ({ success: true, items }) };
}

test('v15.20 lookupSteamAppId matches the store search exactly, then loosely', async () => {
  const exact = await lookupSteamAppId('Stardew Valley', {
    fetchFn: async () => searchResponse([{ id: 413150, name: 'Stardew Valley' }])
  });
  // Stardew Valley is table-known, so this also proves the table short-circuit.
  assert.equal(exact, '413150');

  let seenUrl = '';
  const loose = await lookupSteamAppId('Hades II', {
    fetchFn: async (url) => {
      seenUrl = url;
      return searchResponse([
        { id: 111, name: 'Hades: Something Else' },
        { id: 1145360, name: 'Hades II' }
      ]);
    }
  });
  assert.equal(loose, '1145360', 'exact normalized match preferred over the first result');
  assert.match(seenUrl, /store\.steampowered\.com\/api\/storesearch\/\?term=Hades%20II/);

  const none = await lookupSteamAppId('Definitely Not A Real Game XYZ', {
    fetchFn: async () => searchResponse([{ id: 5, name: 'Totally Different' }])
  });
  assert.equal(none, '', 'no plausible match -> no artwork (icon fallback)');

  const offline = await lookupSteamAppId('Zephyr Protocol Nine', {
    fetchFn: async () => { throw new Error('offline'); }
  });
  assert.equal(offline, '', 'fetch failure degrades to empty');
});

test('v15.20 resolveGameArt returns CDN urls or null', async () => {
  const art = await resolveGameArt({ name: 'Elden Ring', platform: 'steam' });
  assert.equal(art.appid, '1245620');
  assert.match(art.headerUrl, /steam\/apps\/1245620\/header\.jpg/);
  assert.match(art.capsuleUrl, /capsule_616x353\.jpg/);
  const viaField = await resolveGameArt({ name: 'Anything', appid: '570' });
  assert.equal(viaField.appid, '570');
  const missing = await resolveGameArt({ name: 'Valorant' }, { fetchFn: async () => searchResponse([]) });
  assert.equal(missing, null);
});

/* ---------------- client player counter (stubbed fetch) ---------------- */

test('v15.20 fetchPlayerCount reads our server shape and caches', async () => {
  let calls = 0;
  const fetchFn = async (url) => {
    calls += 1;
    assert.match(url, /\/api\/steam\/players\?appid=730$/);
    return { ok: true, json: async () => ({ ok: true, available: true, players: { '730': 1_234_567 } }) };
  };
  const first = await fetchPlayerCount('730', { fetchFn, now: 1000 });
  assert.deepEqual(first, { available: true, count: 1_234_567 });
  const second = await fetchPlayerCount('730', { fetchFn, now: 2000 });
  assert.deepEqual(second, first);
  assert.equal(calls, 1, 'second call served from the 60s cache');

  const unavailable = await fetchPlayerCount('570', {
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, available: false, players: {} }) }),
    now: 1000
  });
  assert.deepEqual(unavailable, { available: false, count: null });

  const bad = await fetchPlayerCount('12x', { fetchFn });
  assert.deepEqual(bad, { available: false, count: null }, 'invalid appid never fetches');
});

/* ---------------- activity shape: appid ---------------- */

test('v15.20 cleanActivity keeps a valid appid and drops anything else', () => {
  const now = Date.now();
  assert.deepEqual(
    cleanActivity({ name: 'Counter-Strike 2', platform: 'steam', source: 'detected', startedAt: now, appid: '730' }, now),
    { name: 'Counter-Strike 2', platform: 'steam', source: 'detected', startedAt: now, appid: '730' }
  );
  const noAppId = cleanActivity({ name: 'Valorant', appid: 'https://evil.example/x.jpg' }, now);
  assert.equal(noAppId.appid, undefined, 'URL-ish appid dropped, never echoed');
  const huge = cleanActivity({ name: 'Game', appid: '123456789' }, now);
  assert.equal(huge.appid, undefined);
  // activityKey keeps the classic format without appid, extends with it.
  assert.equal(activityKey({ name: 'Game', platform: 'steam', source: 'detected' }), 'Game|steam|detected');
  assert.equal(activityKey({ name: 'Game', platform: 'steam', source: 'detected', appid: '730' }), 'Game|steam|detected|730');
});

test('v15.20 cleanClientActivity mirrors the appid rule', () => {
  assert.equal(cleanClientActivity({ name: 'Rust', appid: 252490 }).appid, '252490');
  assert.equal(cleanClientActivity({ name: 'Rust', appid: 'abc' }).appid, undefined);
  assert.equal(cleanClientActivity({ name: 'Rust' }).appid, undefined);
});

/* ---------------- server steam helpers ---------------- */

test('v15.20 parseSteamAppIds validates, dedupes and caps at 10', () => {
  assert.deepEqual(parseSteamAppIds('730,570,730'), ['730', '570']);
  assert.deepEqual(parseSteamAppIds(''), []);
  assert.deepEqual(parseSteamAppIds('abc,../x, 440 '), ['440']);
  assert.deepEqual(parseSteamAppIds(['730', 'bad', 570]), ['730', '570']);
  const many = Array.from({ length: 25 }, (_, i) => String(1000 + i)).join(',');
  assert.equal(parseSteamAppIds(many).length, STEAM_MAX_APPIDS);
  assert.match(steamPlayersUrl('730', 'K E Y'), /appid=730&key=K%20E%20Y/, 'key is URL-encoded');
});

test('v15.20 fetchSteamPlayerCounts without a key never calls Steam', async () => {
  let calls = 0;
  const result = await fetchSteamPlayerCounts(['730'], {
    apiKey: '',
    fetchFn: async () => { calls += 1; return { ok: true, json: async () => ({}) }; }
  });
  assert.deepEqual(result, { available: false, players: {} });
  assert.equal(calls, 0);
});

test('v15.20 fetchSteamPlayerCounts parses counts, caches, and tolerates failures', async () => {
  const cache = new Map();
  const seen = [];
  const fetchFn = async (url) => {
    seen.push(url);
    if (url.includes('appid=730')) {
      return { ok: true, json: async () => ({ response: { player_count: 987_654, result: 1 } }) };
    }
    if (url.includes('appid=570')) throw new Error('steam down');
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const first = await fetchSteamPlayerCounts(['730', '570', '440'], { apiKey: 'TESTKEY', fetchFn, cache, now: 10_000 });
  assert.equal(first.available, true);
  assert.deepEqual(first.players, { '730': 987_654 }, 'failed appids are omitted, not fatal');
  assert.equal(seen.length, 3);
  assert.ok(seen.every((u) => u.includes('key=TESTKEY')));

  const second = await fetchSteamPlayerCounts(['730'], { apiKey: 'TESTKEY', fetchFn, cache, now: 20_000 });
  assert.deepEqual(second.players, { '730': 987_654 });
  assert.equal(seen.length, 3, 'fresh cache hit skips the network');
});

/* ---------------- integration: the endpoint ---------------- */

test('v15.20 GET /api/steam/players validates input and reports availability', async (t) => {
  const previousKey = process.env.STEAM_API_KEY;
  delete process.env.STEAM_API_KEY;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v1520-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  t.after(async () => {
    if (previousKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = previousKey;
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${address.port}`;

  // No STEAM_API_KEY on this host: counter unavailable, artwork unaffected.
  const disabled = await fetch(`${base}/api/steam/players?appid=730`);
  assert.equal(disabled.status, 200);
  assert.deepEqual(await disabled.json(), { ok: true, available: false, players: {} });

  const invalid = await fetch(`${base}/api/steam/players?appid=abc`);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid-appid');

  const missing = await fetch(`${base}/api/steam/players`);
  assert.equal(missing.status, 400);

  const mixed = await fetch(`${base}/api/steam/players?appid=730,evil,570`);
  assert.equal(mixed.status, 200, 'valid ids survive alongside junk');
});

/* ---------------- static wiring ---------------- */

test('v15.20 clients wire artwork + counter into chips, lines and the profile card', async () => {
  const activity = await read('public/js/activity.js');
  assert.match(activity, /from '\.\/game-art\.js'/, 'activity imports the art module');
  assert.match(activity, /enhanceActivityElement\(chip, activity\)/, 'chips get art + counter');
  assert.match(activity, /enhanceActivityElement\(line, activity\)/, 'playing lines get art + counter');
  assert.match(activity, /appid: detectedGame\.appid \|\| knownSteamAppId\(detectedGame\.name\)/, 'detected games carry their appid');
  assert.match(activity, /lookupSteamAppId\(cleaned\.name\)/, 'custom manual games resolve an appid once');

  const art = await read('public/js/game-art.js');
  assert.match(art, /cdn\.fastly\.steamstatic\.com\/steam\/apps/, 'Steam CDN artwork');
  assert.match(art, /store\.steampowered\.com\/api\/storesearch/, 'free store-search lookup');
  assert.match(art, /\/api\/steam\/players\?appid=/, 'same-origin counter endpoint');

  const card = await read('public/js/profile-card.js');
  assert.match(card, /resolveGameArt\(activity\)/, 'profile card resolves artwork');
  assert.match(card, /profile-card-art/, 'capsule banner element');
  assert.match(card, /fetchPlayerCount\(art\.appid\)/, 'live counter fetch');
  assert.match(card, /setInterval\(\(\) => \{ void refreshPlayers\(\); \}, 60_000\)/, 'counter refreshes while open');
  assert.match(card, /clearInterval\(detachPlayersTimer\)/, 'timer cleared on close');

  const css = await read('public/css/activity.css');
  assert.match(css, /\.activity-art-thumb/, 'chip thumbnail styled');
  assert.match(css, /\.profile-card-art \{/, 'banner styled');
  assert.match(css, /\.activity-players::before/, 'live dot on the counter');

  const ui = await read('public/js/i18n/ui.js');
  assert.match(ui, /'activity\.playingCount':/, 'counter label translated (EN+AR)');

  const appJs = await read('src/app.js');
  assert.match(appJs, /app\.get\('\/api\/steam\/players'/, 'server endpoint registered');
});

/* ---------------- version pins ---------------- */

test('v15.20 version pins: 15.24.0 everywhere, steam 1.0.0 tops the libraries log', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '15.24.0');
  assert.match(await read('src/constants.js'), /HUSH_VERSION = '15\.24\.0'/);
  const changelog = JSON.parse(await read('public/changelog.json'));
  assert.equal(changelog.version, '15.24.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.24\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.24\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  const libs = JSON.parse(await read('public/libraries-changelog.json'));
  assert.equal(libs.version, 'libraries-3.22.0');
  assert.equal(libs.entries[2].library, 'steam', 'steam entry documents the Steam integration (below badges 1.0.0)');
  assert.equal(libs.entries[2].version, '1.0.0');
  assert.equal(libs.entries[2].pointsEn.length, libs.entries[2].pointsAr.length);
  assert.ok(libs.entries[2].ts > libs.entries[3].ts, 'entries remain newest-first');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.24\.0"/);
  assert.equal(JSON.parse(await read('desktop/src-tauri/tauri.conf.json')).version, '15.24.0');
  assert.match(await read('public/sw.js'), /hush-shell-v27/, 'SW shell bumped');
});
