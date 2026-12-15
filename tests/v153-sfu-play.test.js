import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { io as connectClient } from 'socket.io-client';

import { createHushServer } from '../src/app.js';
import {
  COMMANDS,
  classifyPlayUrl,
  cleanPlayAttachment,
  executeCommand,
  parseYouTubeId
} from '../src/commands.js';
import { COMMAND_SUGGESTIONS, suggestCommands, suggestionSummary } from '../public/js/chat-commands.js';
import { createSfuManager } from '../src/sfu.js';

/* ---------------- /play classification (unit) ---------------- */

test('v15.3 /play classifies YouTube, direct media and replied-to attachments', () => {
  assert.equal(parseYouTubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=42'), 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeId('https://example.com/watch?v=dQw4w9WgXcQ'), '');
  assert.equal(classifyPlayUrl('https://cdn.example.com/clip.mp4'), 'video');
  assert.equal(classifyPlayUrl('https://cdn.example.com/song.mp3'), 'audio');
  assert.equal(classifyPlayUrl('https://cdn.example.com/pic.gif'), 'image');
  assert.equal(classifyPlayUrl('https://cdn.example.com/doc.pdf'), 'file');

  const youtube = executeCommand({ text: '/play https://www.youtube.com/watch?v=dQw4w9WgXcQ', scope: 'room' });
  assert.equal(youtube.ok, true);
  assert.equal(youtube.play.kind, 'youtube');
  assert.equal(youtube.play.youtubeId, 'dQw4w9WgXcQ');
  assert.equal(youtube.playUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  const direct = executeCommand({ text: '/play https://cdn.example.com/clip.webm', scope: 'server' });
  assert.equal(direct.ok, true);
  assert.equal(direct.play.kind, 'video');
  assert.equal(direct.play.source, 'url');

  const attachment = executeCommand({
    text: '/play',
    scope: 'room',
    context: { playAttachment: { url: '/uploads/ABC123/clip.mp4', name: 'clip.mp4', mime: 'video/mp4', size: 2048 } }
  });
  assert.equal(attachment.ok, true);
  assert.equal(attachment.play.source, 'attachment');
  assert.equal(attachment.play.kind, 'video');
  assert.equal(attachment.play.name, 'clip.mp4');

  const bare = executeCommand({ text: '/play', scope: 'room' });
  assert.equal(bare.ok, false);
  assert.equal(bare.error, 'usage');

  const unsafe = executeCommand({ text: '/play javascript:alert(1)', scope: 'room' });
  assert.equal(unsafe.ok, false);
});

test('v15.3 cleanPlayAttachment rejects traversal, scripts and non-media files', () => {
  assert.equal(cleanPlayAttachment({ url: '/uploads/../secret.mp4', name: 'x.mp4', mime: 'video/mp4' }), null);
  assert.equal(cleanPlayAttachment({ url: 'javascript:alert(1)', name: 'x.mp4', mime: 'video/mp4' }), null);
  assert.equal(cleanPlayAttachment({ url: '/uploads/ABC123/doc.pdf', name: 'doc.pdf', mime: 'application/pdf' }), null);
  assert.equal(cleanPlayAttachment(null), null);
  const image = cleanPlayAttachment({ url: '/uploads/ABC123/anim.gif', name: 'anim.gif', mime: 'image/gif', size: 10 });
  assert.equal(image.kind, 'image');
});

/* ---------------- Animated command widgets (unit) ---------------- */

test('v15.3 /roll /flip /8ball return structured commandFx data', () => {
  const roll = executeCommand({ text: '/roll 2d6', scope: 'room', random: () => 0.99 });
  assert.equal(roll.ok, true);
  assert.deepEqual(roll.commandFx, { name: 'roll', count: 2, sides: 6, rolls: [6, 6], total: 12 });

  const flip = executeCommand({ text: '/flip', scope: 'server', random: () => 0.1 });
  assert.equal(flip.ok, true);
  assert.deepEqual(flip.commandFx, { name: 'flip', result: 'heads' });

  const ball = executeCommand({ text: '/8ball will it rain?', scope: 'room', random: () => 0 });
  assert.equal(ball.ok, true);
  assert.equal(ball.commandFx.name, '8ball');
  assert.equal(ball.commandFx.answer, 'It is certain.');
  assert.match(ball.text, /Answer: It is certain\./);

  const noQuestion = executeCommand({ text: '/8ball', scope: 'room' });
  assert.equal(noQuestion.ok, false);
  assert.equal(noQuestion.commandFx, undefined);
});

/* ---------------- Autocomplete catalog parity ---------------- */

test('v15.3 client autocomplete catalog matches the server catalog', () => {
  assert.equal(COMMAND_SUGGESTIONS.length, 42); // 19 (v15.2) + 22 new in v15.4 + /requestkey in v15.19
  assert.deepEqual(
    COMMAND_SUGGESTIONS.map((c) => c.name).sort(),
    COMMANDS.map((c) => c.name).sort()
  );
  const play = COMMAND_SUGGESTIONS.find((c) => c.name === 'play');
  assert.ok(play.usage.startsWith('/play'));
  assert.ok(suggestionSummary(play, 'en').length > 0);
  assert.ok(suggestionSummary(play, 'ar').length > 0);
  assert.ok(suggestCommands('pl').some((c) => c.name === 'play'));
  assert.ok(suggestCommands('').length >= 19);
  assert.equal(suggestCommands('zzzz').length, 0);
});

/* ---------------- Real mediasoup SFU manager ---------------- */

test('v15.3 SfuManager joins a scope, moves peers between scopes and cleans up', async (t) => {
  const manager = createSfuManager({
    numWorkers: 1,
    log: { error() {}, warn() {}, info() {}, debug() {} }
  });
  t.after(async () => { await manager.close(); });

  const a = await manager.join('room:TEST01', 'peer-a');
  if (!a.ok) {
    t.skip(`mediasoup unavailable in this environment (${a.error})`);
    return;
  }
  assert.equal(a.ok, true);
  assert.ok(Array.isArray(a.rtpCapabilities.codecs));
  assert.deepEqual(a.peers, []);

  const b = await manager.join('room:TEST01', 'peer-b');
  assert.equal(b.ok, true);

  // A peer lives in only ONE scope: joining another moves it.
  const moved = await manager.join('room:TEST02', 'peer-a');
  assert.equal(moved.ok, true);
  assert.equal(manager.getPeer('room:TEST01', 'peer-a'), null);
  assert.ok(manager.getPeer('room:TEST02', 'peer-a'));

  const stats = manager.stats();
  assert.equal(stats.enabled, true);
  assert.ok(stats.workers >= 1);
  assert.ok(stats.rooms >= 2);
  assert.equal(stats.peers, 2);

  manager.removePeerEverywhere('peer-b');
  assert.equal(manager.getPeer('room:TEST01', 'peer-b'), null);
  assert.equal(manager.stats().peers, 1);
});

/* ---------------- Integration: /play by reply, controls, join state ---------------- */

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (response) => resolve(response ?? {}));
  });
}

function once(socket, event, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, handler);
  });
}

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try { value = predicate(); } catch { value = null; }
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 25);
  });
}

test('v15.3 room /play by reply-to-attachment streams, controls relay, and joiners resume', async (t) => {
  const previousWorkers = process.env.HUSH_SFU_WORKERS;
  process.env.HUSH_SFU_WORKERS = '1';
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v153-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  const code = await hush.rooms.generateUniqueCode();
  const clients = [];
  const connect = () => {
    const client = connectClient(url, { transports: ['websocket'], forceNew: true });
    clients.push(client);
    return client;
  };

  t.after(async () => {
    for (const client of clients) client.close();
    await hush.stop();
    if (previousWorkers === undefined) delete process.env.HUSH_SFU_WORKERS;
    else process.env.HUSH_SFU_WORKERS = previousWorkers;
    await rm(dir, { recursive: true, force: true });
  });

  const c1 = connect();
  const c1Messages = [];
  c1.on('chat:message', (message) => c1Messages.push(message));
  await once(c1, 'connect');
  const join1 = await emitAck(c1, 'room:join', { code, name: 'Amira' });
  assert.equal(join1.ok, true);
  assert.equal(join1.playState, null);

  // Uploaded clip message (plaintext room attachment), then a reply to it.
  const sent = await emitAck(c1, 'chat:send', {
    text: 'watch this clip',
    attachment: { url: `/uploads/${code}/clip.mp4`, name: 'clip.mp4', mime: 'video/mp4', size: 2048 }
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const attachmentMessage = await waitFor(() => c1Messages.find((m) => m.attachment?.name === 'clip.mp4'));
  assert.ok(attachmentMessage.id);

  const c2 = connect();
  const c2Messages = [];
  c2.on('chat:message', (message) => c2Messages.push(message));
  await once(c2, 'connect');
  const join2 = await emitAck(c2, 'room:join', { code, name: 'Omar' });
  assert.equal(join2.ok, true);

  const replySent = await emitAck(c2, 'chat:send', { text: 'nice clip', replyToId: attachmentMessage.id });
  assert.equal(replySent.ok, true, JSON.stringify(replySent));
  const replyMessage = await waitFor(() => c2Messages.find((m) => m.replyTo?.messageId === attachmentMessage.id));
  assert.equal(replyMessage.replyTo.hasAttachment, true);
  assert.equal(replyMessage.replyTo.attachmentName, 'clip.mp4');
  assert.equal(replyMessage.replyTo.authorName, 'Amira');

  // SFU signalling derives the scope from room membership.
  const sfuJoin = await emitAck(c1, 'sfu:join', {});
  assert.equal(sfuJoin.ok, true, JSON.stringify(sfuJoin));
  assert.equal(sfuJoin.scopeId, `room:${code}`);
  assert.ok(Array.isArray(sfuJoin.rtpCapabilities.codecs));

  const outsider = connect();
  await once(outsider, 'connect');
  const outsiderJoin = await emitAck(outsider, 'sfu:join', {});
  assert.equal(outsiderJoin.ok, false);
  assert.equal(outsiderJoin.error, 'sfu-no-voice-scope');
  outsider.close();

  // /play with no URL plays the replied-to attachment for everyone.
  const playEvent = once(c2, 'media:play');
  const playAck = await emitAck(c1, 'room:command', { text: '/play', replyToId: attachmentMessage.id });
  assert.equal(playAck.ok, true, JSON.stringify(playAck));
  assert.equal(playAck.command, 'play');
  assert.ok(playAck.playState);
  assert.equal(playAck.playState.kind, 'video');
  assert.equal(playAck.playState.source, 'attachment');
  assert.equal(playAck.playState.url, `/uploads/${code}/clip.mp4`);
  assert.equal(playAck.playState.publishAsCamera, true);

  const broadcastPlay = await playEvent;
  assert.equal(broadcastPlay.id, playAck.playState.id);

  const guardMessage = await waitFor(() => c2Messages.find((m) => m.playState?.id === playAck.playState.id));
  assert.equal(guardMessage.isGuard, true);
  assert.equal(guardMessage.replyTo.messageId, attachmentMessage.id);

  // A late joiner resumes the same playback from the join ack.
  const c3 = connect();
  await once(c3, 'connect');
  const join3 = await emitAck(c3, 'room:join', { code, name: 'Lina' });
  assert.equal(join3.ok, true);
  assert.equal(join3.playState?.id, playAck.playState.id);
  assert.equal(join3.room?.playState?.id, playAck.playState.id);

  // Controls relay to the publisher; stale controls are rejected.
  const controlEvent = once(c1, 'media:play:control');
  const controlAck = await emitAck(c2, 'media:play:control', { action: 'pause', playStateId: playAck.playState.id });
  assert.equal(controlAck.ok, true, JSON.stringify(controlAck));
  const relayed = await controlEvent;
  assert.equal(relayed.action, 'pause');
  assert.equal(relayed.playStateId, playAck.playState.id);
  assert.equal(relayed.byName, 'Omar');

  const staleAck = await emitAck(c2, 'media:play:control', { action: 'pause', playStateId: 'no-such-play' });
  assert.equal(staleAck.ok, false);
  assert.equal(staleAck.error, 'stale-play');

  const stopEvent = once(c2, 'media:play:stop');
  const stopAck = await emitAck(c1, 'media:play:stop', { id: playAck.playState.id });
  assert.equal(stopAck.ok, true);
  assert.equal(stopAck.stopped, true);
  const stopBroadcast = await stopEvent;
  assert.equal(stopBroadcast.id, playAck.playState.id);

  // YouTube plays through the synchronized iframe path (no camera publishing).
  const ytAck = await emitAck(c1, 'room:command', { text: '/play https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.equal(ytAck.ok, true, JSON.stringify(ytAck));
  assert.equal(ytAck.playState.kind, 'youtube');
  assert.equal(ytAck.playState.youtubeId, 'dQw4w9WgXcQ');
  assert.equal(ytAck.playState.publishAsCamera, false);

  const health = await fetch(`${url}/api/health`).then((response) => response.json());
  assert.ok(health.sfu, 'health reports SFU stats');
  assert.equal(health.sfu.enabled, true);
  assert.ok(health.sfu.rooms >= 1);
});

/* ---------------- Static wiring ---------------- */

test('v15.3 pages wire playback, replies, autocomplete, fx and SFU joins', async () => {
  const root = path.resolve('public');
  const [roomJs, serverJs, roomHtml, serverHtml, uiJs, baseCss] = await Promise.all([
    readFile(path.join(root, 'js/room.js'), 'utf8'),
    readFile(path.join(root, 'js/server.js'), 'utf8'),
    readFile(path.join(root, 'room.html'), 'utf8'),
    readFile(path.join(root, 'server.html'), 'utf8'),
    readFile(path.join(root, 'js/i18n/ui.js'), 'utf8'),
    readFile(path.join(root, 'css/base.css'), 'utf8')
  ]);

  for (const needle of [
    'MediaPlaybackController',
    'media:play:stop',
    'media:play:control',
    'attachCommandAutocomplete',
    'mountCommandFx(message, bubble)',
    'replyToId',
    "joinSfu({ force: true })",
    "isOn('play')",
    'appendReplyQuote'
  ]) {
    assert.ok(roomJs.includes(needle), `room.js wires ${needle}`);
  }
  for (const needle of [
    'MediaPlaybackController',
    'server:media:play:stop',
    'server:media:play:control',
    'stashPlayStates',
    'state.playStates',
    "joinSfu({ force: true })",
    "isOn('play')",
    'replyToId: state.replyTo?.id'
  ]) {
    assert.ok(serverJs.includes(needle), `server.js wires ${needle}`);
  }

  assert.ok(roomHtml.includes('id="media-stage"'), 'room page has the play stage');
  assert.ok(roomHtml.includes('id="room-reply-preview"'), 'room page has reply preview');
  assert.ok(roomHtml.includes('id="command-menu"'), 'room page has the command menu');
  assert.ok(serverHtml.includes('id="server-media-stage"'), 'server page has the play stage');
  assert.ok(serverHtml.includes('id="server-command-menu"'), 'server page has the command menu');

  for (const key of ['play.title', 'play.by', 'play.pause', 'play.resume', 'play.back10', 'play.forward10']) {
    assert.ok(uiJs.includes(`'${key}'`), `i18n has ${key}`);
  }
  for (const needle of ['.media-stage', '.cmd-coin', '.cmd-8ball', '.command-menu', '.cmd-die']) {
    assert.ok(baseCss.includes(needle), `base.css styles ${needle}`);
  }
});

test('v15.4 version is 15.24.0 everywhere and the SFU bundle ships', async () => {
  const pkg = JSON.parse(await readFile(path.resolve('package.json'), 'utf8'));
  const changelog = JSON.parse(await readFile(path.resolve('public/changelog.json'), 'utf8'));
  assert.equal(pkg.version, '15.24.0');
  assert.equal(changelog.version, '15.24.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.24\.0:/);
  assert.ok(changelog.entries.some((e) => /v15\.17/.test(e.titleEn)), 'v15.17 entry retained below');
  assert.ok(changelog.entries.some((e) => /v15\.8/.test(e.titleEn)), 'v15.8 entry retained');
  assert.ok(changelog.entries.some((e) => /v15\.3/.test(e.titleEn)), 'v15.3 entry still present below v15.7');
  assert.match(pkg.scripts['build:sfu-client'], /esbuild/);

  const bundle = await stat(path.resolve('public/js/vendor/mediasoup-client.js'));
  assert.ok(bundle.size > 50_000, 'mediasoup-client bundle is present');
});
