import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectClientUpload, safeClientAttachmentUrl } from '../public/js/hush-guard-client.js';

test('Hush Guard Client rejects disguised names and keeps inert HTML uploads allowed', () => {
  assert.deepEqual(inspectClientUpload({ name: 'photo.jpg\u202E.exe', size: 10, type: 'application/octet-stream' }), {
    ok: false, problem: 'unsupported'
  });
  assert.deepEqual(inspectClientUpload({ name: 'notes.html', size: 10, type: 'text/html' }), {
    ok: true, problem: null
  });
  assert.equal(inspectClientUpload({ name: 'large.mp4', size: 101 * 1024 * 1024, type: 'video/mp4' }).problem, 'video-too-large');
});

test('Hush Guard Client allows only local attachment URLs or decrypted blob URLs', () => {
  assert.equal(safeClientAttachmentUrl('/uploads/ROOM/file.txt'), '/uploads/ROOM/file.txt');
  assert.equal(safeClientAttachmentUrl('/uploads/../server-secrets'), null);
  assert.equal(safeClientAttachmentUrl('/uploads/%2e%2e/server-secrets'), null);
  assert.equal(safeClientAttachmentUrl('/uploads/%252e%252e/server-secrets'), null);
  assert.equal(safeClientAttachmentUrl('javascript:alert(1)'), null);
  assert.equal(safeClientAttachmentUrl('/uploads/server-srv_123abc/file.bin', '/uploads/server-'), '/uploads/server-srv_123abc/file.bin');
  assert.equal(safeClientAttachmentUrl('blob:https://hush.test/id'), 'blob:https://hush.test/id');
});