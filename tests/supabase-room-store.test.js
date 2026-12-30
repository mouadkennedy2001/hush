import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, access, unlink, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSupabaseRoomStore, SupabaseRoomStore } from '../src/supabase-room-store.js';
import { RoomManager } from '../src/rooms.js';
import { createHushServer } from '../src/app.js';

class MockQuery {
  constructor(client, table) {
    this.client = client;
    this.table = table;
    this.action = 'select';
    this.filters = [];
    this.value = null;
    this.values = null;
  }

  select() { return this; }
  limit() { return this; }
  range(start, end) { this.rangeStart = start; this.rangeEnd = end; return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  in(column, values) { this.filters.push((row) => values.includes(row[column])); return this; }
  upsert(value) { this.action = 'upsert'; this.value = value; return this; }
  insert(value) { this.action = 'insert'; this.values = value; return this; }
  update(value) { this.action = 'update'; this.value = value; return this; }
  delete() { this.action = 'delete'; return this; }

  async maybeSingle() {
    const { data, error } = await this.execute();
    return { data: data?.[0] ?? null, error };
  }

  then(resolve, reject) { return this.execute().then(resolve, reject); }

  async execute() {
    const rows = this.client.tables.get(this.table);
    if (!rows) return { data: null, error: { code: 'PGRST205', message: `table ${this.table} missing` } };

    if (this.action === 'upsert') {
      const key = this.table === 'hush_room_state' ? 'code' : 'object_path';
      const index = rows.findIndex((row) => row[key] === this.value[key]);
      if (index < 0) rows.push({ ...this.value });
      else rows[index] = { ...rows[index], ...this.value };
      return { data: null, error: null };
    }

    if (this.action === 'insert') {
      for (const row of this.values) {
        rows.push({ seq: ++this.client.seq, updated_at: new Date().toISOString(), ...row });
      }
      return { data: null, error: null };
    }

    const matching = rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.action === 'update') {
      for (const row of matching) Object.assign(row, this.value);
    } else if (this.action === 'delete') {
      this.client.tables.set(this.table, rows.filter((row) => !matching.includes(row)));
    }
    const data = this.action === 'select'
      ? matching.slice(this.rangeStart ?? 0, (this.rangeEnd ?? matching.length - 1) + 1)
      : null;
    return { data, error: null };
  }
}

function createMockSupabase({ missingTables = false } = {}) {
  const tables = missingTables
    ? new Map()
    : new Map([
        ['hush_room_state', []],
        ['hush_room_messages', []],
        ['hush_room_files', []]
      ]);
  const objects = new Map();
  const client = {
    seq: 0,
    tables,
    from(table) {
      if (missingTables) return new MockQuery(client, table);
      assert.ok(tables.has(table), `unexpected table: ${table}`);
      return new MockQuery(client, table);
    },
    storage: {
      async getBucket() {
        return missingTables ? { data: null, error: { statusCode: 404 } } : { data: { id: 'hush-room-files' }, error: null };
      },
      from() {
        return {
          async upload(objectPath, body) {
            objects.set(objectPath, Buffer.from(body));
            return { data: { path: objectPath }, error: null };
          },
          async download(objectPath) {
            const body = objects.get(objectPath);
            return body
              ? { data: new Blob([body]), error: null }
              : { data: null, error: { statusCode: '404', message: 'not found' } };
          },
          async list(prefix) {
            const names = [...objects.keys()]
              .filter((key) => key.startsWith(`${prefix}/`) && !key.slice(prefix.length + 1).includes('/'))
              .map((key) => ({ name: key.slice(prefix.length + 1), id: key }));
            return { data: names, error: null };
          },
          async remove(paths) {
            for (const objectPath of paths) objects.delete(objectPath);
            return { data: [], error: null };
          }
        };
      }
    }
  };
  return { client, tables, objects };
}

function sampleMeta(overrides = {}) {
  return {
    code: 'K7M2QX',
    createdAt: 1700000000000,
    updatedAt: Date.now(),
    name: 'Cloud Room',
    adminClosed: false,
    protected: false,
    customSounds: [],
    ...overrides
  };
}

test('SupabaseRoomStore encrypts room uploads at rest and decrypts with metadata', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hush-room-file-'));
  try {
    const source = path.join(directory, 'image.png');
    const plaintext = Buffer.from('private room attachment');
    await writeFile(source, plaintext);
    const { client, objects } = createMockSupabase();
    const store = new SupabaseRoomStore({ client, encryptionKey: Buffer.alloc(32, 9) });
    await store.init();
    await store.uploadFile('K7M2QX', 'image.png', source, 'image/png');

    const stored = objects.get('K7M2QX/image.png');
    assert.notDeepEqual(stored, plaintext);
    assert.equal(stored.subarray(0, 5).toString(), 'HUSH1');
    const downloaded = await store.downloadFile('K7M2QX', 'image.png');
    assert.equal(downloaded.contentType, 'image/png');
    assert.deepEqual(downloaded.buffer, plaintext);
    assert.equal(await store.downloadFile('K7M2QX', 'missing.png'), null);
    await assert.rejects(store.downloadFile('K7M2QX', '../secret'));
    await assert.rejects(store.uploadFile('bad', 'image.png', source, 'image/png'));
    await assert.rejects(store.downloadFile('K7M2QX', 'sub/../../secret'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('SupabaseRoomStore saves, loads and deletes room state and messages without mixing blobs', async () => {
  const { client, tables } = createMockSupabase();
  const store = new SupabaseRoomStore({ client, encryptionKey: Buffer.alloc(32, 1) });
  await store.init();

  const messages = [
    { id: 'm1', type: 'text', text: 'first', authorId: 'p1', createdAt: 10 },
    { id: 'm2', type: 'text', text: 'second', authorId: 'p2', createdAt: 20 }
  ];
  await store.saveRoom('K7M2QX', sampleMeta(), messages);

  const metaRow = tables.get('hush_room_state')[0];
  assert.equal(metaRow.code, 'K7M2QX');
  assert.equal(metaRow.data.name, 'Cloud Room');
  assert.equal('messages' in metaRow.data, false, 'metadata row must not contain the messages array');

  const loaded = await store.loadRoom('K7M2QX');
  assert.equal(loaded.meta.name, 'Cloud Room');
  assert.deepEqual(loaded.messages.map((m) => m.text), ['first', 'second']);

  // Overwrite with fewer messages: old rows must not linger.
  await store.saveRoom('K7M2QX', sampleMeta({ name: 'Renamed' }), messages.slice(0, 1));
  const updated = await store.loadRoom('K7M2QX');
  assert.equal(updated.meta.name, 'Renamed');
  assert.deepEqual(updated.messages.map((m) => m.text), ['first']);

  const list = await store.listRoomMetas();
  assert.equal(list.length, 1);
  assert.equal(list[0].data.name, 'Renamed');

  await store.deleteRoom('K7M2QX');
  assert.equal(await store.loadRoom('K7M2QX'), null);
  assert.equal(tables.get('hush_room_messages').length, 0);
});

test('createSupabaseRoomStore validates env and falls back gracefully when schema is missing', async () => {
  assert.equal(await createSupabaseRoomStore({ env: {} }), null);
  await assert.rejects(createSupabaseRoomStore({ env: { SUPABASE_URL: 'https://x.supabase.co' } }));
  await assert.rejects(createSupabaseRoomStore({
    env: { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_test' }
  }));

  const { client } = createMockSupabase({ missingTables: true });
  const warnings = [];
  const fallback = await createSupabaseRoomStore({
    env: {
      SUPABASE_URL: 'https://x.supabase.co',
      SUPABASE_SECRET_KEY: 'sb_secret_test',
      HUSH_FILE_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64')
    },
    client,
    log: { warn: (msg) => warnings.push(msg) }
  });
  assert.equal(fallback, null);
  assert.equal(warnings.length, 1);
});

test('RoomManager persists and reloads rooms from roomStore instead of local JSON files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-room-store-mgr-'));
  try {
    const { client } = createMockSupabase();
    const roomStore = new SupabaseRoomStore({ client, encryptionKey: Buffer.alloc(32, 3) });
    const dataDir = path.join(dir, 'data');
    const uploadsDir = path.join(dir, 'uploads');
    const log = { warn() {}, error() {}, info() {} };

    const mgr1 = new RoomManager({ dataDir, uploadsDir, roomStore, log });
    await mgr1.init();
    const room1 = await mgr1.getOrCreate('K7M2QX');
    await mgr1.setRoomName(room1, 'Cloud Room');
    await mgr1.addMessage(room1, {
      id: 'm1',
      type: 'text',
      text: 'hello cloud',
      authorId: 'p1',
      authorName: 'Ali',
      createdAt: Date.now(),
      reactions: {}
    });
    await assert.rejects(access(path.join(dataDir, 'K7M2QX.json')));

    const mgr2 = new RoomManager({ dataDir, uploadsDir, roomStore, log });
    await mgr2.init();
    assert.equal(await mgr2.codeExists('K7M2QX'), true);
    assert.equal(await mgr2.codeExists('ZZZZZZ'), false);

    const room2 = await mgr2.getOrCreate('K7M2QX');
    assert.equal(room2.name, 'Cloud Room');
    assert.equal(room2.messages.length, 1);
    assert.equal(room2.messages[0].text, 'hello cloud');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP room uploads go to Supabase roomStore and download from it when local disk is empty', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-room-http-store-'));
  const { client, objects } = createMockSupabase();
  const roomStore = new SupabaseRoomStore({ client, encryptionKey: Buffer.alloc(32, 4) });
  await roomStore.init();

  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    roomStore,
    serverStore: null,
    log: { warn() {}, error() {}, info() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;

  try {
    const created = await fetch(`${url}/api/rooms`, { method: 'POST' }).then((r) => r.json());
    const code = created.code;
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lZ7GAAAAAElFTkSuQmCC',
      'base64'
    );
    const form = new FormData();
    form.append('file', new Blob([png], { type: 'image/png' }), 'pixel.png');
    const uploadRes = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: form });
    assert.equal(uploadRes.status, 201);
    const body = await uploadRes.json();
    assert.match(body.url, new RegExp(`^/uploads/${code}/.+\\.png$`));

    const relativePath = body.url.slice(`/uploads/${code}/`.length);
    const cloudBlob = objects.get(`${code}/${relativePath}`);
    assert.ok(cloudBlob, 'expected file to be uploaded to room storage bucket');
    assert.equal(cloudBlob.subarray(0, 5).toString(), 'HUSH1');

    // Simulate a second instance (or ephemeral container): local file is gone.
    await unlink(path.join(dir, 'uploads', code, relativePath));
    await assert.rejects(access(path.join(dir, 'uploads', code, relativePath)));

    const served = await fetch(`${url}${body.url}`);
    assert.equal(served.status, 200);
    assert.match(served.headers.get('content-type'), /image\/png/);
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    const servedBytes = Buffer.from(await served.arrayBuffer());
    assert.deepEqual(servedBytes, png);

    await roomStore.deleteFilesForRoom(code);
    assert.equal(objects.size, 0);
  } finally {
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
