import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanActivity, activityKey, ACTIVITY_PLATFORMS } from '../src/activity.js';
import { createHushServer } from '../src/app.js';
import { io as ioClient } from 'socket.io-client';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const onceConnect = (s) => s.connected ? Promise.resolve() : new Promise((r, j) => { s.once('connect', r); s.once('connect_error', j); });
const ack = (s, ev, p) => new Promise((resolve) => s.emit(ev, p, resolve));
const waitFor = (s, ev, predicate, label, ms = 5000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms);
  const handler = (payload) => {
    if (!predicate(payload)) return;
    clearTimeout(timer);
    s.off(ev, handler);
    resolve(payload);
  };
  s.on(ev, handler);
});

/* ---------------- cleaner ---------------- */

test('cleanActivity normalizes a valid activity and drops extra fields', () => {
  const now = 1_700_000_000_000;
  const cleaned = cleanActivity({
    name: '  Valorant  ', platform: 'PC', source: 'detected', startedAt: now - 1000,
    evil: '<script>alert(1)</script>', url: 'https://x.example/game'
  }, now);
  assert.deepEqual(cleaned, { name: 'Valorant', platform: 'pc', source: 'detected', startedAt: now - 1000 });
});

test('cleanActivity rejects empty, URL-ish and non-object payloads', () => {
  assert.equal(cleanActivity(null), null);
  assert.equal(cleanActivity('Fortnite'), null);
  assert.equal(cleanActivity(['Fortnite']), null);
  assert.equal(cleanActivity({ name: '   ' }), null);
  assert.equal(cleanActivity({ name: 'https://evil.example/play' }), null);
  assert.equal(cleanActivity({ name: '/uploads/x.png' }), null);
  assert.equal(cleanActivity({}), null);
});

test('cleanActivity clamps platform/source and caps the name + timestamps', () => {
  const now = 1_700_000_000_000;
  const long = cleanActivity({ name: 'x'.repeat(200), platform: 'sega', source: 'magic', startedAt: now + 10_000_000 }, now);
  assert.equal(long.name.length, 64);
  assert.equal(long.platform, 'other');
  assert.equal(long.source, 'manual');
  assert.equal(long.startedAt, now, 'far-future timestamps fall back to now');
  for (const platform of ACTIVITY_PLATFORMS) {
    assert.equal(cleanActivity({ name: 'Game', platform }, now).platform, platform);
  }
  assert.equal(activityKey({ name: 'Game', platform: 'steam', source: 'detected' }), 'Game|steam|detected');
  assert.equal(activityKey(null), '');
});

/* ---------------- rooms over sockets ---------------- */

test('room activity: broadcast, join payload, chat stamp and clear', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-activity-'));
  const hush = await createHushServer({
    port: 0, host: '127.0.0.1',
    dataDir: path.join(dir, 'data'), uploadsDir: path.join(dir, 'uploads')
  });
  const address = await hush.start();
  const url = `http://127.0.0.1:${address.port}`;
  const alice = ioClient(url, { transports: ['websocket'], forceNew: true });
  const bob = ioClient(url, { transports: ['websocket'], forceNew: true });
  const carol = ioClient(url, { transports: ['websocket'], forceNew: true });
  try {
    await Promise.all([onceConnect(alice), onceConnect(bob), onceConnect(carol)]);
    const ja = await ack(alice, 'room:join', { code: 'ACT1', name: 'Alice', deviceId: 'device-activity-1' });
    assert.equal(ja.ok, true);
    const jb = await ack(bob, 'room:join', { code: 'ACT1', name: 'Bob', deviceId: 'device-activity-2' });
    assert.equal(jb.ok, true);

    // Alice starts playing (the desktop app would send exactly this shape).
    const heard = waitFor(bob, 'peer:updated',
      (p) => p.id === ja.self.id && p.activity?.name === 'Valorant', 'room activity broadcast');
    const sent = await ack(alice, 'activity:update', {
      activity: { name: 'Valorant', platform: 'pc', source: 'detected', startedAt: Date.now() - 5000 }
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.activity.platform, 'pc');
    const updated = await heard;
    assert.equal(updated.activity.source, 'detected');

    // A late joiner sees the activity in the participant list.
    const jc = await ack(carol, 'room:join', { code: 'ACT1', name: 'Carol', deviceId: 'device-activity-3' });
    assert.equal(jc.ok, true);
    const alicePublic = jc.room.participants.find((p) => p.name === 'Alice');
    assert.equal(alicePublic.activity.name, 'Valorant');
    assert.equal('deviceHash' in alicePublic, false, 'private hashes stay hidden');

    // Chat stamps what the author was playing when the message was sent.
    const heardMsg = waitFor(carol, 'chat:message', (m) => m.text === 'gg last night', 'room chat stamp');
    const chatAck = await ack(alice, 'chat:send', { text: 'gg last night' });
    assert.equal(chatAck.ok, true);
    const message = await heardMsg;
    assert.equal(message.authorActivity?.name, 'Valorant');
    assert.equal(message.authorActivity?.platform, 'pc');

    // Invalid payloads are rejected without clearing the current activity.
    const bad = await ack(alice, 'activity:update', { activity: { name: 'https://evil.example/x' } });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid-activity');

    // Explicit null clears the activity everywhere.
    const cleared = waitFor(bob, 'peer:updated',
      (p) => p.id === ja.self.id && p.activity === null, 'room activity clear');
    const clearAck = await ack(alice, 'activity:update', { activity: null });
    assert.equal(clearAck.ok, true);
    assert.equal(clearAck.activity, null);
    await cleared;
  } finally {
    alice.disconnect(); bob.disconnect(); carol.disconnect();
    await hush.stop();
  }
});

/* ---------------- servers over sockets ---------------- */

test('server activity: join payload, live update, voice occupancy and chat stamp', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-activity-srv-'));
  const hush = await createHushServer({
    port: 0, host: '127.0.0.1',
    dataDir: path.join(dir, 'data'), uploadsDir: path.join(dir, 'uploads')
  });
  const address = await hush.start();
  const url = `http://127.0.0.1:${address.port}`;
  const alice = ioClient(url, { transports: ['websocket'], forceNew: true });
  const bob = ioClient(url, { transports: ['websocket'], forceNew: true });
  try {
    const created = await fetch(`${url}/api/servers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Gamers', ownerName: 'Ahmed', ownerDeviceId: 'device-activity-owner' })
    });
    assert.equal(created.status, 201);
    const { server } = await created.json();
    const voice = server.channels.find((c) => c.type === 'voice');
    const text = server.channels.find((c) => c.type === 'text');
    assert.ok(voice && text);

    await Promise.all([onceConnect(alice), onceConnect(bob)]);
    // Owner joins already playing (join-payload activity).
    const ja = await ack(alice, 'server:join', {
      serverId: server.id, name: 'Ahmed', deviceId: 'device-activity-owner',
      activity: { name: 'Counter-Strike 2', platform: 'steam', source: 'detected' }
    });
    assert.equal(ja.ok, true);
    const jb = await ack(bob, 'server:join', {
      serverId: server.id, name: 'Guest', deviceId: 'device-activity-guest', inviteCode: server.inviteCode
    });
    assert.equal(jb.ok, true);
    const ownerOnline = jb.membersOnline.find((m) => m.id === ja.self.id);
    assert.equal(ownerOnline.activity?.name, 'Counter-Strike 2');
    assert.equal(ownerOnline.activity?.platform, 'steam');

    // Voice occupancy carries the activity too.
    const joinedVoice = await ack(alice, 'server:voice:join', { channelId: voice.id });
    assert.equal(joinedVoice.ok, true);
    const bobVoice = await ack(bob, 'server:voice:join', { channelId: voice.id });
    assert.equal(bobVoice.ok, true);
    const occupancySeen = waitFor(bob, 'server:voice:occupancy',
      (p) => p.voiceOccupancy?.[voice.id]?.some((m) => m.id === ja.self.id && m.activity?.name === 'Minecraft'),
      'voice occupancy activity');
    // Re-emit occupancy proof by toggling Alice's activity while in voice.
    const heardSwitch = waitFor(bob, 'server:activity:updated',
      (p) => p.id === ja.self.id && p.activity?.name === 'Minecraft', 'server activity switch');
    const switched = await ack(alice, 'activity:update', {
      activity: { name: 'Minecraft', platform: 'pc', source: 'manual' }
    });
    assert.equal(switched.ok, true);
    await heardSwitch;
    const occupancy = await occupancySeen;
    assert.ok(occupancy.voiceOccupancy[voice.id].find((m) => m.id === ja.self.id).activity?.name, 'occupancy entry carries an activity');

    // Chat stamps the author's current activity.
    const heardMsg = waitFor(bob, 'server:chat:message', (m) => m.text === 'queue up', 'server chat stamp');
    const sentChat = await ack(alice, 'server:chat:send', { channelId: text.id, text: 'queue up' });
    assert.equal(sentChat.ok, true);
    const message = await heardMsg;
    assert.equal(message.authorActivity?.name, 'Minecraft');

    // Clearing hides it again for fresh joiners.
    const cleared = await ack(alice, 'activity:update', { activity: null });
    assert.equal(cleared.ok, true);
    const late = ioClient(url, { transports: ['websocket'], forceNew: true });
    try {
      await onceConnect(late);
      const jl = await ack(late, 'server:join', {
        serverId: server.id, name: 'Late', deviceId: 'device-activity-late', inviteCode: server.inviteCode
      });
      assert.equal(jl.ok, true);
      const ownerNow = jl.membersOnline.find((m) => m.id === ja.self.id);
      assert.equal(ownerNow.activity, null);
    } finally {
      late.disconnect();
    }
  } finally {
    alice.disconnect(); bob.disconnect();
    await hush.stop();
  }
});

/* ---------------- wiring contract ---------------- */

test('pages + desktop shell wire the activity feature end to end', async () => {
  const [roomJs, serverJs, activityJs, profileCardJs, roomHtml, serverHtml, libRs] = await Promise.all([
    readFile(path.join(ROOT, 'public/js/room.js'), 'utf8'),
    readFile(path.join(ROOT, 'public/js/server.js'), 'utf8'),
    readFile(path.join(ROOT, 'public/js/activity.js'), 'utf8'),
    readFile(path.join(ROOT, 'public/js/profile-card.js'), 'utf8'),
    readFile(path.join(ROOT, 'public/room.html'), 'utf8'),
    readFile(path.join(ROOT, 'public/server.html'), 'utf8'),
    readFile(path.join(ROOT, 'desktop/src-tauri/src/lib.rs'), 'utf8')
  ]);

  // Shared client module: desktop-gated broadcast + manual picker.
  assert.match(activityJs, /get_running_games/);
  assert.match(activityJs, /activity:update/);
  assert.match(activityJs, /inDesktopApp\(\)/);
  assert.match(activityJs, /hush:activity/);

  // Rooms + servers render it and send join-payload activity.
  for (const page of [roomJs, serverJs]) {
    assert.match(page, /initActivity\(/);
    assert.match(page, /getOutgoingActivity\(\)/);
    assert.match(page, /createPlayingChip\(/);
    assert.match(page, /openProfileCard\(/);
  }
  assert.match(roomJs, /createPlayingLine\(/);
  assert.match(serverJs, /server:activity:updated/);

  // Profile popover exists and is shared.
  assert.match(profileCardJs, /openProfileCard/);
  assert.match(profileCardJs, /profile-card-activity/);

  // Both pages load the stylesheet, the gamepad icon and the settings mount.
  for (const html of [roomHtml, serverHtml]) {
    assert.match(html, /css\/activity\.css/);
    assert.match(html, /id="i-gamepad"/);
    assert.match(html, /data-activity-settings/);
  }

  // Desktop shell: detection command registered + known-game fallback logic.
  assert.match(libRs, /async fn get_running_games/);
  assert.match(libRs, /resolve_running_games/);
  assert.match(libRs, /get_running_games,/);
});
