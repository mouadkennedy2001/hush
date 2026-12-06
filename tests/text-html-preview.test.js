import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, mkdir, writeFile, utimes, access } from 'node:fs/promises';
import { createHushServer } from '../src/app.js';
import { RoomManager } from '../src/rooms.js';
import {
  DEFAULT_UPLOAD_TTL_MS,
  sweepUploadDir,
  collectUploadRefs,
  uploadTtlMsFromEnv
} from '../src/upload-cleanup.js';
import { TEXT_UPLOAD_EXTENSIONS, UPLOAD_EXTENSIONS } from '../src/constants.js';
import { calculateVideoBitrates } from '../public/js/upload-utils.js';

function assertMissing(promise) {
  return promise.then(
    () => { throw new Error('expected the file to be gone: ' + p); },
    () => undefined
  );
}

function assertPresent(promise, label) {
  return promise.then(
    () => undefined,
    (error) => { throw new Error(`expected ${label} to exist: ${error.message}`); }
  );
}

test('text-like extensions are allowed and reported as text/plain', async () => {
  assert.ok(UPLOAD_EXTENSIONS.has('.html'), '.html is an allowed upload extension');
  for (const ext of ['.txt', '.md', '.csv', '.html', '.htm', '.json', '.log']) {
    assert.ok(TEXT_UPLOAD_EXTENSIONS.has(ext), `${ext} is a text upload`);
  }
});

test('video bitrate budget stays under the cap for long clips', () => {
  const duration = 2 * 60 * 60;
  const maxBytes = 100 * 1024 * 1024;
  const targetBps = (maxBytes * 8 * 0.86) / duration;
  const { audioBps, videoBps } = calculateVideoBitrates(duration, maxBytes, true);
  assert.ok(audioBps + videoBps <= targetBps);
});

async function startHush(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-text-preview-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  t.after(async () => {
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const address = await hush.start(0, '127.0.0.1');
  return { hush, url: `http://127.0.0.1:${address.port}` };
}

test('room upload: .html is accepted, stored and served as inert text', async (t) => {
  const { hush, url } = await startHush(t);
  const code = await hush.rooms.generateUniqueCode();
  await hush.rooms.getOrCreate(code);

  const htmlForm = new FormData();
  htmlForm.append('file', new Blob(['<h1>hello</h1><script>/* x */</script>'], { type: 'text/plain' }), 'page.html');
  const response = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: htmlForm });
  assert.equal(response.status, 201, 'an .html upload is accepted (preview, not execution)');
  const data = await response.json();
  assert.equal(data.mime, 'text/plain', 'text-like uploads are stored as text/plain');
  assert.ok(data.url.endsWith('.html'), 'the stored name keeps the .html extension');

  const served = await fetch(url + data.url);
  assert.equal(served.status, 200);
  assert.match(served.headers.get('content-type') || '', /text\/plain/, 'served content-type is text/plain');
  assert.equal(served.headers.get('content-disposition'), null, 'shared text links open inline as inert text');
  const text = await served.text();
  assert.ok(text.includes('<script>/* x */</script>'), 'file contents are intact');

  // Binary/NUL content is rejected for text-like extensions.
  const binaryForm = new FormData();
  binaryForm.append('file', new Blob([Buffer.from([0x00, 0x01, 0x02])], { type: 'text/plain' }), 'bad.txt');
  const binaryResponse = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: binaryForm });
  assert.equal(binaryResponse.status, 415, 'NUL bytes make a text upload invalid');

  // Dangerous extensions are still rejected.
  const exeForm = new FormData();
  exeForm.append('file', new Blob(['MZ'], { type: 'application/octet-stream' }), 'run.exe');
  const exeResponse = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: exeForm });
  assert.equal(exeResponse.status, 415, '.exe is still rejected');
});

test('orphan upload sweep: unreferenced old files are deleted, referenced files kept', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-sweep-'));
  const dataDir = path.join(dir, 'data');
  const uploadsDir = path.join(dir, 'uploads');
  await mkdir(dataDir, { recursive: true });
  const now = Date.now();
  const rooms = new RoomManager({ dataDir, uploadsDir, uploadTtlMs: 60_000, now: () => now });
  await rooms.init();
  const code = await rooms.generateUniqueCode();
  const room = await rooms.getOrCreate(code);
  await rooms.addMessage(room, { text: 'see this', attachment: { url: `/uploads/${code}/keep.txt`, name: 'keep.txt', mime: 'text/plain', size: 4 } });

  const roomDir = path.join(uploadsDir, code);
  await mkdir(roomDir, { recursive: true });
  await writeFile(path.join(roomDir, 'keep.txt'), 'keep');
  await writeFile(path.join(roomDir, 'orphan.txt'), 'orphan');
  const oldTime = now - 120_000;
  await utimes(path.join(roomDir, 'orphan.txt'), oldTime / 1000, oldTime / 1000);

  const result = await rooms.pruneOrphanUploads(now);
  assert.equal(result.removed, 1, 'only the unreferenced old file is removed');
  await assertMissing(access(path.join(roomDir, 'orphan.txt')));
  await assertPresent(access(path.join(roomDir, 'keep.txt')), 'referenced file');

  // sweepUploadDir unit behaviour: keep-set wins over age.
  const sweepRoot = path.join(dir, 'sweep-root');
  await mkdir(path.join(sweepRoot, 'sub'), { recursive: true });
  await writeFile(path.join(sweepRoot, 'referenced.txt'), 'r');
  await writeFile(path.join(sweepRoot, 'sub', 'old.txt'), 'o');
  const oldSweepTime = now - 120_000;
  await utimes(path.join(sweepRoot, 'sub', 'old.txt'), oldSweepTime / 1000, oldSweepTime / 1000);
  const refs = collectUploadRefs(['/uploads/ABC/referenced.txt'], '/uploads/ABC/');
  const removed = await sweepUploadDir(sweepRoot, refs, now, 60_000);
  assert.equal(removed, 1, 'only the unreferenced old file is deleted');
  await assertPresent(access(path.join(sweepRoot, 'referenced.txt')), 'sweep referenced file');

  // Env parsing.
  assert.equal(uploadTtlMsFromEnv({}), DEFAULT_UPLOAD_TTL_MS);
  assert.equal(uploadTtlMsFromEnv({ HUSH_UPLOAD_TTL_DAYS: '3' }), 3 * 24 * 60 * 60 * 1000);
  assert.equal(uploadTtlMsFromEnv({ HUSH_UPLOAD_TTL_DAYS: 'bogus' }), DEFAULT_UPLOAD_TTL_MS);
  assert.equal(uploadTtlMsFromEnv({ HUSH_UPLOAD_TTL_DAYS: '0' }), DEFAULT_UPLOAD_TTL_MS);
});

test('server request timeout allows long uploads', async (t) => {
  const { hush } = await startHush(t);
  assert.equal(hush.server.requestTimeout, 30 * 60 * 1000);
  assert.equal(hush.server.headersTimeout, 60 * 1000);
  assert.equal(hush.server.timeout, 0);
});
