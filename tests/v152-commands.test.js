import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { io as connectClient } from 'socket.io-client';

import { createHushServer } from '../src/app.js';
import { AuditLog, cleanAuditField, sanitizeAuditEvent } from '../src/audit-log.js';
import {
  COMMANDS,
  COMMAND_VERSION,
  MAX_REMIND_MS,
  cleanPlayUrl,
  commandsForScope,
  executeCommand,
  findCommand,
  parseCommand
} from '../src/commands.js';
import { createHushGuard } from '../src/hush-guard-server.js';
import {
  DEFAULT_VOICE_CHANNEL_TTL_MS,
  DEFAULT_VOICE_REAPER_INTERVAL_MS,
  MIN_VOICE_REAPER_INTERVAL_MS,
  shouldReapVoiceChannel,
  voiceChannelTtlFromEnv,
  voiceReaperIntervalFromEnv
} from '../src/voice-reaper.js';

/* ---------------- Commands: parser + catalog ---------------- */

test('v15.2 command parser accepts names/aliases and rejects plain text', () => {
  assert.deepEqual(parseCommand('/help'), { name: 'help', argument: '', raw: '/help' });
  assert.equal(parseCommand('/PLAY https://example.com/a.mp3').name, 'play');
  assert.equal(findCommand('dice').name, 'roll');
  assert.equal(findCommand('commands').name, 'help');
  assert.equal(findCommand('nope'), null);
  assert.equal(parseCommand('hello'), null);
  assert.equal(parseCommand(null), null);
});

test('v15.2 catalog is bilingual, scoped, and complete', () => {
  assert.equal(COMMAND_VERSION, '1.4.0'); // bumped in v15.4 (22 new commands)
  assert.ok(COMMANDS.length >= 19);
  for (const command of COMMANDS) {
    assert.ok(command.usage.startsWith('/'), `${command.name} has usage`);
    assert.ok(command.summaryEn && command.summaryAr, `${command.name} is bilingual`);
    assert.ok(command.scope.includes('room'), `${command.name} works in rooms`);
  }
  assert.equal(commandsForScope('room').length, COMMANDS.length);
  // v15.4: pin/unpin are room-only (the server UI has no pinning).
  assert.ok(commandsForScope('server').length < COMMANDS.length);
  assert.ok(!commandsForScope('server').some((c) => c.name === 'pin'));
});

test('v15.2 /help lists commands and focuses one command in both languages', () => {
  const all = executeCommand({ text: '/help', scope: 'room', lang: 'en' });
  assert.equal(all.ok, true);
  for (const command of COMMANDS) assert.match(all.text, new RegExp(`/${command.name}`));

  const arabic = executeCommand({ text: '/help play', scope: 'server', lang: 'ar' });
  assert.equal(arabic.ok, true);
  assert.match(arabic.text, /\/play/);
  assert.match(arabic.text, /الاستخدام/);

  const missing = executeCommand({ text: '/help nope', scope: 'room' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, 'unknown');
});

/* ---------------- Commands: safe execution ---------------- */

test('v15.2 /play only accepts public http(s) URLs', () => {
  assert.equal(cleanPlayUrl('https://cdn.example.com/song.mp3'), 'https://cdn.example.com/song.mp3');
  assert.equal(cleanPlayUrl('javascript:alert(1)'), '');
  assert.equal(cleanPlayUrl('data:text/html,hi'), '');
  assert.equal(cleanPlayUrl('https://user:pass@example.com/a.mp3'), '');
  assert.equal(cleanPlayUrl('file:///etc/passwd'), '');

  const ok = executeCommand({ text: '/play https://example.com/a.mp4', scope: 'room' });
  assert.equal(ok.ok, true);
  assert.equal(ok.playUrl, 'https://example.com/a.mp4');
  const blocked = executeCommand({ text: '/play javascript:alert(1)', scope: 'room' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'usage');
});

test('v15.2 deterministic commands use the injected RNG', () => {
  assert.equal(executeCommand({ text: '/roll 2d6', random: () => 0 }).text, '2d6: 1 + 1 = 2');
  assert.equal(executeCommand({ text: '/flip', random: () => 0.1 }).text, 'Coin: Heads');
  assert.equal(executeCommand({ text: '/flip', lang: 'ar', random: () => 0.9 }).text, 'العملة: ظهر');
  const ball = executeCommand({ text: '/8ball is it safe?', random: () => 0 });
  assert.match(ball.text, /is it safe\?/);
  assert.match(ball.text, /It is certain/);
});

test('v15.2 /me /shrug /poll /remind produce sanitized actions', () => {
  const me = executeCommand({ text: '/me waves\u202e', selfName: 'Amira' });
  assert.equal(me.text, 'Amira waves');

  const shrug = executeCommand({ text: '/shrug fine' });
  assert.equal(shrug.text, 'fine ¯\\_(ツ)_/¯');

  const poll = executeCommand({ text: '/poll Lunch? | pizza | sushi', scope: 'server' });
  assert.equal(poll.ok, true);
  assert.match(poll.text, /1\. pizza/);
  assert.match(poll.text, /2\. sushi/);

  const remind = executeCommand({ text: '/remind 10m stand up', selfName: 'Jon' });
  assert.equal(remind.ok, true);
  assert.equal(remind.action, 'remind');
  assert.equal(remind.remindText, 'stand up');
  assert.equal(remind.remindBy, 'Jon');
  assert.ok(remind.remindAt > Date.now());
  assert.ok(remind.remindAt <= Date.now() + 10 * 60_000 + 1000);

  const tooLong = executeCommand({ text: '/remind 99d forever' });
  assert.ok(tooLong.remindAt <= Date.now() + MAX_REMIND_MS + 1000);
});

test('v15.2 /audit is staff-only and /guard, /stats, /who, /whois read context', () => {
  const audit = executeCommand({
    text: '/audit 5', isStaff: true,
    context: { audit: [{ at: Date.now(), type: 'moderation.kick', actor: 'Amira', detail: 'Jon' }] }
  });
  assert.equal(audit.ok, true);
  assert.match(audit.text, /moderation\.kick/);

  const forbidden = executeCommand({ text: '/audit', isStaff: false });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error, 'forbidden');

  const guard = executeCommand({ text: '/guard', context: { guard: { mode: 'enforce', scanned: 4, blocked: 1 } } });
  assert.match(guard.text, /enforce/);
  assert.match(guard.text, /4/);

  const stats = executeCommand({
    text: '/stats', scope: 'server',
    context: { stats: { name: 'Ops', people: 3, messages: 8, channels: 2, createdAt: 1700000000000 } }
  });
  assert.match(stats.text, /Ops/);
  assert.match(stats.text, /Channels: 2/);

  const context = { people: [{ name: 'Amira', isHost: true }, { name: 'Jon', micOn: true }, { name: 'Hush Guard', isGuard: true }] };
  assert.match(executeCommand({ text: '/who', context }).text, /Amira/);
  const whois = executeCommand({ text: '/whois am', context });
  assert.equal(whois.ok, true);
  assert.match(whois.text, /host/);
  assert.equal(executeCommand({ text: '/whois zed', context }).error, 'not-found');
});

test('v15.2 unknown commands and /version are explicit', () => {
  const unknown = executeCommand({ text: '/nope', lang: 'ar' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown');
  assert.match(unknown.text, /أمر غير معروف/);

  const version = executeCommand({ text: '/version', context: { version: '15.2.0', pingVersion: '1.6.0' } });
  assert.match(version.text, /15\.2\.0/);
  assert.match(version.text, /PING OP v1\.6\.0/);
});

/* ---------------- Audit log ---------------- */

test('v15.2 audit sanitizes fields and keeps a bounded newest-first ring', () => {
  assert.equal(cleanAuditField(' a\u202eb\tc '), 'a b c');
  assert.equal(sanitizeAuditEvent({ type: '' }), null);
  const entry = sanitizeAuditEvent({ type: 'moderation.kick', actor: 'Amira', detail: 'x'.repeat(400), ipHash: 'abc' });
  assert.equal(entry.detail.length, 240);
  assert.equal(entry.actor, 'Amira');

  const log = new AuditLog({ persist: false, maxInMemory: 3, now: () => 1000 });
  for (let index = 0; index < 5; index += 1) {
    log.record({ type: 'command.used', actor: `u${index}`, roomCode: 'ROOM01', detail: `/${index}` });
  }
  const stats = log.stats();
  assert.equal(stats.kept, 3);
  assert.equal(stats.total, 5);
  assert.equal(stats.dropped, 2);
  const listed = log.list({ roomCode: 'ROOM01', limit: 2 });
  assert.equal(listed.length, 2);
  assert.equal(listed[0].detail, '/4');
  assert.equal(listed[1].detail, '/3');
  assert.equal(log.list({ serverId: 'nope' }).length, 0);
});

test('v15.2 audit persists JSONL and reloads its tail', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new AuditLog({ dataDir: dir });
  await first.init();
  first.record({ type: 'voice.temp-room.created', actor: 'Amira', serverId: 'srv1', detail: 'Quick talk' });
  first.record({ type: 'upload.disclosed', actor: 'Jon', roomCode: 'ROOM01', detail: 'note.txt' });
  await first.stop();

  const text = await readFile(path.join(dir, 'audit.log'), 'utf8');
  assert.equal(text.trim().split('\n').length, 2);

  const second = new AuditLog({ dataDir: dir });
  await second.init();
  const entries = second.list({ limit: 10 });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].type, 'upload.disclosed');
  assert.equal(second.list({ serverId: 'srv1' })[0].detail, 'Quick talk');
  await second.stop();
});

/* ---------------- Voice lifecycle ---------------- */

test('v15.2 voice TTL defaults to 50h and the reaper is configurable', () => {
  assert.equal(DEFAULT_VOICE_CHANNEL_TTL_MS, 50 * 60 * 60 * 1000);
  assert.equal(voiceChannelTtlFromEnv({}), DEFAULT_VOICE_CHANNEL_TTL_MS);
  assert.equal(voiceChannelTtlFromEnv({ HUSH_VOICE_CHANNEL_TTL_MS: '1000' }), 1000);
  assert.equal(voiceChannelTtlFromEnv({ HUSH_VOICE_CHANNEL_TTL_MS: 'nope' }), DEFAULT_VOICE_CHANNEL_TTL_MS);

  assert.equal(voiceReaperIntervalFromEnv({}), DEFAULT_VOICE_REAPER_INTERVAL_MS);
  assert.equal(voiceReaperIntervalFromEnv({ HUSH_VOICE_REAPER_INTERVAL_MS: '0' }), 0);
  assert.equal(voiceReaperIntervalFromEnv({ HUSH_VOICE_REAPER_INTERVAL_MS: '5' }), MIN_VOICE_REAPER_INTERVAL_MS);
});

test('v15.2 shouldReapVoiceChannel never reaps occupied or fresh channels', () => {
  const now = 1_000_000;
  assert.equal(shouldReapVoiceChannel({ occupied: true, idleSince: 0, now, ttlMs: 10 }), false);
  assert.equal(shouldReapVoiceChannel({ occupied: false, idleSince: now - 5, now, ttlMs: 10 }), false);
  assert.equal(shouldReapVoiceChannel({ occupied: false, idleSince: now - 20, now, ttlMs: 10 }), true);
  assert.equal(shouldReapVoiceChannel({ occupied: false, idleSince: null, now, ttlMs: 10 }), false);
  assert.equal(shouldReapVoiceChannel({ occupied: false, idleSince: now - 20, now, ttlMs: 0 }), true);
});

/* ---------------- Hush Guard counters ---------------- */

test('v15.2 Hush Guard stats count every outcome', async () => {
  const disabled = createHushGuard({ mode: 'off', scanner: { scanBuffer: async () => ({ status: 'clean' }) }, log: {} });
  assert.equal((await disabled.inspectBuffer(Buffer.from('x'))).status, 'disabled');
  assert.equal(disabled.stats().disabled, 1);

  const guard = createHushGuard({
    mode: 'enforce',
    scanner: {
      scanBuffer: async () => ({ status: 'clean' }),
      scanFile: async () => { throw new Error('clamd down'); }
    },
    log: {}
  });
  assert.equal((await guard.inspectBuffer(Buffer.from('x'))).status, 'clean');
  assert.equal((await guard.inspectBuffer(Buffer.from('x'), { encrypted: true })).status, 'skipped-encrypted');
  assert.equal((await guard.inspectFile('x')).status, 'unavailable');
  const stats = guard.stats();
  assert.equal(stats.mode, 'enforce');
  assert.equal(stats.inspected, 3);
  assert.equal(stats.clean, 1);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.unavailable, 1);
  assert.equal(stats.scanned, 3);
});

/* ---------------- Integration: room:command, audit HTTP, voice reaper ---------------- */

function once(socket, event, timeoutMs = 5000) {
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

function join(socket, code, name) {
  return new Promise((resolve, reject) => {
    socket.emit('room:join', { code, name }, (response) => {
      if (response?.ok) resolve(response);
      else reject(new Error(response?.error || 'join-failed'));
    });
  });
}

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (response) => resolve(response ?? {}));
  });
}

test('v15.2 room:command returns a guard message, audits it, and keeps /clear local', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-v152-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  const code = await hush.rooms.generateUniqueCode();
  const client = connectClient(url, { transports: ['websocket'], forceNew: true });

  t.after(async () => {
    client.close();
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await once(client, 'connect');
  await join(client, code, 'Amira');

  const broadcast = once(client, 'chat:message');
  const ack = await emitAck(client, 'room:command', { text: '/help play', lang: 'ar' });
  assert.equal(ack.ok, true);
  assert.equal(ack.command, 'help');
  const message = await broadcast;
  assert.equal(message.isGuard, true);
  assert.equal(message.authorName, 'Hush Guard');
  assert.match(message.text, /\/play/);

  const clear = await emitAck(client, 'room:command', { text: '/clear' });
  assert.equal(clear.ok, true);
  assert.equal(clear.action, 'clear');

  const notCommand = await emitAck(client, 'room:command', { text: 'hello' });
  assert.equal(notCommand.ok, false);
  assert.equal(notCommand.error, 'not-a-command');

  const audit = hush.audit.list({ roomCode: code, limit: 10 });
  assert.ok(audit.some((entry) => entry.type === 'command.used' && entry.detail === '/help'));
  assert.ok(audit.some((entry) => entry.type === 'command.used' && entry.detail === '/clear'));

  const health = await fetch(`${url}/api/health`).then((response) => response.json());
  assert.equal(health.audit.version, '1.0.0');
  assert.ok(health.audit.total >= 2);

  const ping = await fetch(`${url}/api/ping/op`).then((response) => response.json());
  assert.equal(ping.ok, true);
  assert.equal(ping.version, '1.6.0');
});

test('v15.2 reaper deletes empty temporary rooms and idle permanent voice channels', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-voice-'));
  process.env.HUSH_VOICE_CHANNEL_TTL_MS = '1';
  process.env.HUSH_VOICE_REAPER_INTERVAL_MS = '0';
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    delete process.env.HUSH_VOICE_CHANNEL_TTL_MS;
    delete process.env.HUSH_VOICE_REAPER_INTERVAL_MS;
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const created = await fetch(`${url}/api/servers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Voice Test', ownerName: 'Amira', ownerDeviceId: 'voice-device-1' })
  }).then((response) => response.json());
  const server = created.server;
  const voiceChannel = server.channels.find((channel) => channel.type === 'voice');
  assert.ok(voiceChannel, 'server starts with a voice channel');

  // First sweep records "seen empty"; the second sees the expired 1ms TTL.
  await hush.realtime.reapVoice();
  const first = await fetch(`${url}/api/servers/${server.id}?deviceId=voice-device-1`).then((response) => response.json());
  assert.ok(first.server.channels.some((channel) => channel.id === voiceChannel.id));

  await new Promise((resolve) => setTimeout(resolve, 10));
  const result = await hush.realtime.reapVoice();
  assert.equal(result.channels, 1);
  const after = await fetch(`${url}/api/servers/${server.id}?deviceId=voice-device-1`).then((response) => response.json());
  assert.equal(after.server.channels.some((channel) => channel.id === voiceChannel.id), false);

  assert.ok(hush.audit.list({ serverId: server.id }).some((entry) => entry.type === 'voice.channel.reaped'));
});
