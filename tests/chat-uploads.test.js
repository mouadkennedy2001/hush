import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { createHushServer } from '../src/app.js';
import {
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  maxUploadBytesForAttachment,
  UPLOAD_EXTENSIONS
} from '../src/constants.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

// Smallest structurally valid MP4 header file-type recognises.
const MP4_HEADER = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

function mp4OfSize(size) {
  const bytes = Buffer.alloc(size);
  MP4_HEADER.copy(bytes);
  return bytes;
}

test('upload limits: 8 MB normal files, 100 MB videos', () => {
  assert.equal(MAX_UPLOAD_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_VIDEO_UPLOAD_BYTES, 100 * 1024 * 1024);
  assert.equal(maxUploadBytesForAttachment({ mime: 'video/mp4', name: 'clip.mp4' }), MAX_VIDEO_UPLOAD_BYTES);
  assert.equal(maxUploadBytesForAttachment({ mime: 'application/octet-stream', name: 'clip.mp4' }), MAX_VIDEO_UPLOAD_BYTES);
  assert.equal(maxUploadBytesForAttachment({ mime: 'image/png', name: 'shot.png' }), MAX_UPLOAD_BYTES);
  assert.equal(maxUploadBytesForAttachment({ mime: 'application/zip', name: 'bundle.zip' }), MAX_UPLOAD_BYTES);
  for (const extension of ['.mp4', '.webm', '.mov', '.zip', '.rar', '.7z', '.tar', '.gz']) {
    assert.ok(UPLOAD_EXTENSIONS.has(extension), `${extension} is allowed`);
  }
});

test('room uploads: video above 8 MB is accepted, plain files stay capped', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-video-upload-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    log: { warn() {}, error() {} }
  });
  const address = await hush.start(0, '127.0.0.1');
  const url = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const code = await hush.rooms.generateUniqueCode();
  await hush.rooms.getOrCreate(code);

  const videoForm = new FormData();
  videoForm.append('file', new Blob([mp4OfSize(9 * 1024 * 1024)], { type: 'video/mp4' }), 'clip.mp4');
  const videoResponse = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: videoForm });
  assert.equal(videoResponse.status, 201, 'a 9 MB video uses the 100 MB video budget');
  const video = await videoResponse.json();
  assert.match(video.url, new RegExp(`^/uploads/${code}/[a-f0-9-]+\\.mp4$`));
  assert.equal(video.mime, 'video/mp4');
  const servedVideo = await fetch(url + video.url);
  assert.equal(servedVideo.status, 200);
  assert.equal(servedVideo.headers.get('content-disposition'), null, 'videos play inline');

  const textForm = new FormData();
  textForm.append('file', new Blob(['a'.repeat(9 * 1024 * 1024)], { type: 'text/plain' }), 'notes.txt');
  const textResponse = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: textForm });
  assert.equal(textResponse.status, 413, 'non-video files are still limited to 8 MB');

  const archiveForm = new FormData();
  archiveForm.append('file', new Blob([Buffer.from('504b0304140000000800', 'hex')], { type: 'application/zip' }), 'bundle.zip');
  const archiveResponse = await fetch(`${url}/api/rooms/${code}/upload`, { method: 'POST', body: archiveForm });
  assert.equal(archiveResponse.status, 201, 'zip archives are supported');
});
