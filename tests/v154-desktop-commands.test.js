import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COMMANDS,
  COMMAND_VERSION,
  commandsForScope,
  evaluateExpression,
  executeCommand,
  findCommand
} from '../src/commands.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ---------------- v15.4 catalog: 22 new commands ---------------- */

const NEW_COMMANDS = [
  'joke', 'quote', 'calc', 'afk', 'mood', 'now',
  'mic', 'cam', 'screen', 'hand', 'deafen', 'focus',
  'night', 'day', 'large', 'small', 'lang',
  'pin', 'unpin', 'search', 'copy', 'export'
];

test('v15.4 catalog adds 22 bilingual commands (42 total since v15.19 /requestkey)', () => {
  assert.equal(COMMAND_VERSION, '1.4.0');
  assert.equal(COMMANDS.length, 42);
  for (const name of NEW_COMMANDS) {
    const command = findCommand(name);
    assert.ok(command, `${name} exists`);
    assert.ok(command.usage.startsWith('/'), `${name} has usage`);
    assert.ok(command.summaryEn && command.summaryAr, `${name} is bilingual`);
  }
  // Aliases resolve to the canonical commands.
  assert.equal(findCommand('math').name, 'calc');
  assert.equal(findCommand('mute').name, 'mic');
  assert.equal(findCommand('dark').name, 'night');
  assert.equal(findCommand('bigtext').name, 'large');
  assert.equal(findCommand('language').name, 'lang');
});

test('v15.4 pin/unpin are room-only', () => {
  assert.deepEqual(findCommand('pin').scope, ['room']);
  assert.deepEqual(findCommand('unpin').scope, ['room']);
  assert.ok(!commandsForScope('server').some((c) => c.name === 'pin'));
  const wrongScope = executeCommand({ text: '/pin', scope: 'server' });
  assert.equal(wrongScope.ok, false);
  assert.equal(wrongScope.error, 'wrong-scope');
});

/* ---------------- Safe calculator ---------------- */

test('v15.4 evaluateExpression computes safely without eval', () => {
  assert.equal(evaluateExpression('2+3*4'), 14);
  assert.equal(evaluateExpression('(10-2)/4'), 2);
  assert.equal(evaluateExpression('10%3'), 1);
  assert.equal(evaluateExpression('-5+2'), -3);
  assert.equal(evaluateExpression('1/3'), 0.333333);
  // Hostile / invalid input never executes and reports null.
  assert.equal(evaluateExpression('process.exit()'), null);
  assert.equal(evaluateExpression('1;2'), null);
  assert.equal(evaluateExpression('1/0'), null);
  assert.equal(evaluateExpression(''), null);
  assert.equal(evaluateExpression('2**3'), null);
  assert.equal(evaluateExpression('((2)'), null);
});

test('v15.4 /calc posts the result and rejects bad expressions', () => {
  const ok = executeCommand({ text: '/calc 2+3*4', scope: 'room' });
  assert.equal(ok.ok, true);
  assert.match(ok.text, /= 14/);
  const bad = executeCommand({ text: '/calc process.exit()', scope: 'room' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'usage');
});

/* ---------------- Entertainment / presence ---------------- */

test('v15.4 /joke, /quote, /afk, /mood and /now respond in both languages', () => {
  const joke = executeCommand({ text: '/joke', scope: 'room', lang: 'en', random: () => 0 });
  assert.equal(joke.ok, true);
  assert.ok(joke.text.length > 0);
  const jokeAr = executeCommand({ text: '/joke', scope: 'server', lang: 'ar', random: () => 0 });
  assert.equal(jokeAr.ok, true);

  const quote = executeCommand({ text: '/quote', scope: 'room', random: () => 0.5 });
  assert.equal(quote.ok, true);
  assert.ok(quote.text.length > 0);

  const afk = executeCommand({ text: '/afk grabbing coffee', scope: 'room', selfName: 'Mouad' });
  assert.equal(afk.ok, true);
  assert.match(afk.text, /Mouad is AFK: grabbing coffee/);

  const mood = executeCommand({ text: '/mood happy', scope: 'server', selfName: 'Mouad' });
  assert.equal(mood.ok, true);
  assert.match(mood.text, /feeling happy/);
  assert.equal(executeCommand({ text: '/mood', scope: 'room' }).ok, false);

  const now = executeCommand({ text: '/now', scope: 'room' });
  assert.equal(now.ok, true);
  assert.match(now.text, /UTC/);
});

/* ---------------- Local device / appearance / lang actions ---------------- */

test('v15.4 device commands carry a clientAction for every scope', () => {
  for (const name of ['mic', 'cam', 'screen', 'hand', 'deafen', 'focus']) {
    const res = executeCommand({ text: `/${name}`, scope: 'room' });
    assert.equal(res.ok, true, name);
    assert.deepEqual(res.clientAction, { name });
  }
});

test('v15.4 appearance and language commands carry typed clientActions', () => {
  assert.deepEqual(executeCommand({ text: '/night', scope: 'room' }).clientAction, { name: 'theme', value: 'dark' });
  assert.deepEqual(executeCommand({ text: '/day', scope: 'server' }).clientAction, { name: 'theme', value: 'light' });
  assert.deepEqual(executeCommand({ text: '/large', scope: 'room' }).clientAction, { name: 'fontsize', value: 'large' });
  assert.deepEqual(executeCommand({ text: '/small', scope: 'room' }).clientAction, { name: 'fontsize', value: 'small' });
  assert.deepEqual(executeCommand({ text: '/lang ar', scope: 'room' }).clientAction, { name: 'lang', value: 'ar' });
  assert.deepEqual(executeCommand({ text: '/lang en', scope: 'room' }).clientAction, { name: 'lang', value: 'en' });
  assert.deepEqual(executeCommand({ text: '/lang', scope: 'room' }).clientAction, { name: 'lang', value: 'toggle' });
});

/* ---------------- Message management ---------------- */

test('v15.4 /pin needs a replied-to message and passes its id through', () => {
  const missing = executeCommand({ text: '/pin', scope: 'room' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'usage');
  const ok = executeCommand({
    text: '/pin', scope: 'room',
    context: { replyMessageId: 'msg-123' }
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.clientAction, { name: 'pin', messageId: 'msg-123' });

  // Hostile ids are cleaned before they reach the client.
  const hostile = executeCommand({
    text: '/pin', scope: 'room',
    context: { replyMessageId: 'x<script>alert(1)</script>' }
  });
  assert.equal(hostile.ok, true);
  assert.ok(!hostile.clientAction.messageId.includes('<'));
});

test('v15.4 /search, /copy and /export carry clientActions', () => {
  const search = executeCommand({ text: '/search hello world', scope: 'server' });
  assert.deepEqual(search.clientAction, { name: 'search', query: 'hello world' });

  const copy = executeCommand({
    text: '/copy', scope: 'room',
    context: { replyText: 'the exact message text' }
  });
  assert.deepEqual(copy.clientAction, { name: 'copy', text: 'the exact message text' });

  const exp = executeCommand({ text: '/export', scope: 'server' });
  assert.deepEqual(exp.clientAction, { name: 'export' });
});

/* ---------------- Desktop app (Tauri) contract ---------------- */

test('v15.4 desktop shell registers the hush:// scheme and stays icon/scheme-safe', async () => {
  const conf = JSON.parse(await readFile(path.join(ROOT, 'desktop/src-tauri/tauri.conf.json'), 'utf8'));
  assert.deepEqual(conf.plugins['deep-link'].desktop.schemes, ['hush']);
  assert.equal(conf.bundle.active, true);
  assert.ok(conf.bundle.icon.includes('icons/icon.ico'));

  const manifest = JSON.parse(await readFile(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8'));
  assert.ok(
    (manifest.protocol_handlers || []).some((h) => h.protocol === 'web+hush' || h.protocol === 'hush'),
    'PWA registers a hush protocol handler as a progressive fallback'
  );

  const lib = await readFile(path.join(ROOT, 'desktop/src-tauri/src/lib.rs'), 'utf8');
  assert.match(lib, /parse_deep_link/);
  assert.match(lib, /single.instance|single_instance/);
  // The deep-link parser is covered by Rust unit tests in the same file.
  assert.match(lib, /parses_hush_room_and_server_links/);
});

test('v15.4 web pages wire the command menu, tour and desktop deep link', async () => {
  const room = await readFile(path.join(ROOT, 'public/js/room.js'), 'utf8');
  assert.match(room, /command-actions\.js/);
  assert.match(room, /command-menu\.js/);
  assert.match(room, /onboarding\.js/);
  assert.match(room, /hush:\/\/r\//);

  const server = await readFile(path.join(ROOT, 'public/js/server.js'), 'utf8');
  assert.match(server, /command-actions\.js/);
  assert.match(server, /command-menu\.js/);

  const landing = await readFile(path.join(ROOT, 'public/js/landing.js'), 'utf8');
  assert.match(landing, /app-link/);
});
