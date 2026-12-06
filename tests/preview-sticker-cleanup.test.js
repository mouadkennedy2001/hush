import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function read(rel) {
  return readFile(path.join(ROOT, rel), 'utf8');
}

test('text preview: attachment-preview.js renders escaped text with copy link', async () => {
  const source = await read('public/js/attachment-preview.js');
  assert.ok(source.includes('createTextAttachmentPreview'), 'exports the preview factory');
  assert.ok(source.includes('textContent = content'), 'file content is inserted via textContent (never parsed)');
  assert.ok(source.includes('MAX_TEXT_PREVIEW_BYTES'), 'large previews are truncated');
  assert.ok(source.includes('isShareableUploadUrl'), 'copy-link only for same-origin upload URLs');
  assert.ok(source.includes("startsWith('/uploads/')"), 'shareable links are /uploads/ URLs');
});

test('rooms and servers render text attachments through the preview module', async () => {
  const room = await read('public/js/room.js');
  const server = await read('public/js/server.js');
  assert.ok(room.includes("import { createTextAttachmentPreview } from './attachment-preview.js'"), 'room.js imports the preview');
  assert.ok(server.includes("import { createTextAttachmentPreview } from './attachment-preview.js'"), 'server.js imports the preview');
  assert.ok(room.includes('if (isTextAttachment(attachment))'), 'room.js routes text attachments to the preview');
  assert.ok(server.includes('if (isTextAttachment({ name, mime }))'), 'server.js routes text attachments to the preview');
});

test('custom stickers: unused stickers are pruned and sends reset the timer', async () => {
  const source = await read('public/js/custom-stickers.js');
  assert.ok(source.includes('CUSTOM_STICKER_UNUSED_TTL_MS'), 'unused TTL constant');
  assert.ok(source.includes('export async function markCustomStickerUsed'), 'markCustomStickerUsed exported');
  assert.ok(source.includes('export async function pruneCustomStickers'), 'pruneCustomStickers exported');
  assert.ok(source.includes('export function startCustomStickerCleanup'), 'startCustomStickerCleanup exported');
  const gifPanel = await read('public/js/gif-panel.js');
  assert.ok(gifPanel.includes('pruneCustomStickers'), 'gif-panel prunes unused stickers');
  assert.ok(gifPanel.includes('markCustomStickerUsed'), 'gif-panel marks stickers used on send');
});

test('video compression helpers exist in upload-utils.js', async () => {
  const source = await read('public/js/upload-utils.js');
  for (const marker of ['export function canCompressVideo', 'export function shouldCompressVideo', 'export async function compressVideo']) {
    assert.ok(source.includes(marker), `${marker} present`);
  }
  assert.ok(source.includes('MediaRecorder'), 'compression uses MediaRecorder');
  assert.ok(source.includes('captureStream'), 'compression draws frames onto a canvas stream');
});

test('room.css styles the text preview', async () => {
  const css = await read('public/css/room.css');
  assert.ok(css.includes('.file-card-group'), 'file-card-group styles');
  assert.ok(css.includes('.file-text-preview'), 'file-text-preview styles');
  assert.ok(css.includes('.file-card-btn'), 'file-card-btn styles');
});

test('server HTTP timeout is configured for large uploads', async () => {
  const source = await read('src/app.js');
  assert.ok(source.includes('server.requestTimeout = 30 * 60 * 1000'), 'requestTimeout set to 30 minutes');
  // The setting must come after the PING OP hardening (which forces 35s).
  const hardeningIndex = source.indexOf('pingOpServer.applyHardening(server)');
  const timeoutIndex = source.indexOf('server.requestTimeout = 30 * 60 * 1000');
  assert.ok(hardeningIndex < timeoutIndex, 'requestTimeout configured after applyHardening');
});
