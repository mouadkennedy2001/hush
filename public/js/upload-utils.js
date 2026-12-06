// Shared chat upload helpers (rooms + permanent servers).
//
// Rules:
//  - images / text / PDFs / archives: 8 MB
//  - videos: 100 MB
//  - images are re-encoded to WebP before upload when that makes them smaller
//    (GIFs are never touched so their animation survives)
//  - uploads report real progress through XHR so the UI can show a live bar

export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_BYTES = 100 * 1024 * 1024;

export const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv']);
export const ARCHIVE_EXTENSIONS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz']);
// Text-like uploads are shown with an inert, escaped preview in chat and
// are always served back as text/plain.
export const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.csv', '.html', '.htm', '.json', '.log']);
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;

export const UPLOAD_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif',
  '.pdf', ...TEXT_EXTENSIONS,
  ...ARCHIVE_EXTENSIONS,
  ...VIDEO_EXTENSIONS
]);

// GIFs (and animated WebP/AVIF) keep their animation; only still raster
// photos are re-encoded. PNG/JPEG are where the real savings are anyway.
const COMPRESSIBLE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const IMAGE_COMPRESSION_THRESHOLD = 180 * 1024;
const MAX_IMAGE_DIMENSION = 2048;
const IMAGE_QUALITY = 0.82;

export function extensionOf(name) {
  const match = String(name || '').toLowerCase().match(/\.[a-z0-9]+$/);
  return match ? match[0] : '';
}

export function isVideoFile(file) {
  if (!file) return false;
  if (String(file.type || '').toLowerCase().startsWith('video/')) return true;
  return VIDEO_EXTENSIONS.has(extensionOf(file.name));
}

export function isImageFile(file) {
  if (!file) return false;
  if (String(file.type || '').toLowerCase().startsWith('image/')) return true;
  return ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif'].includes(extensionOf(file.name));
}

/** True for text-like files (shown with an escaped preview, never executed). */
export function isTextFile(file) {
  return Boolean(file) && TEXT_EXTENSIONS.has(extensionOf(file.name));
}

/** True for a stored attachment whose name indicates text. */
export function isTextAttachment(attachment) {
  return Boolean(attachment) && TEXT_EXTENSIONS.has(extensionOf(attachment.name));
}

export function isCompressibleImage(file) {
  if (!file || extensionOf(file.name) === '.gif') return false;
  const type = String(file.type || '').toLowerCase();
  if (type && !type.startsWith('image/')) return false;
  return COMPRESSIBLE_IMAGE_EXTENSIONS.has(extensionOf(file.name));
}

export function shouldCompressImage(file) {
  return Boolean(file) && isCompressibleImage(file) && file.size > IMAGE_COMPRESSION_THRESHOLD;
}

export function maxUploadBytesForFile(file) {
  return isVideoFile(file) ? MAX_VIDEO_UPLOAD_BYTES : MAX_UPLOAD_BYTES;
}

/** null when fine, otherwise 'unsupported' | 'too-large' | 'video-too-large'. */
export function validateUploadFile(file) {
  if (!file) return 'unsupported';
  if (!UPLOAD_EXTENSIONS.has(extensionOf(file.name))) return 'unsupported';
  if (file.size > maxUploadBytesForFile(file)) {
    return isVideoFile(file) ? 'video-too-large' : 'too-large';
  }
  return null;
}

export function formatUploadBytes(size) {
  const value = Number(size);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/**
 * Re-encode an image to WebP, downscaling huge photos. Returns the original
 * file whenever compression fails or would not save space.
 */
export async function compressImage(file) {
  if (!shouldCompressImage(file)) return file;
  let bitmap = null;
  try {
    bitmap = await decodeImage(file);
    const width = bitmap.width || bitmap.naturalWidth || 0;
    const height = bitmap.height || bitmap.naturalHeight || 0;
    if (!width || !height) return file;

    const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(width, height));
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext('2d', { alpha: true });
    if (!context) return file;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, targetWidth, targetHeight);

    const blob = await canvasToBlob(canvas, 'image/webp', IMAGE_QUALITY);
    if (!blob || blob.size >= file.size * 0.98) return file;
    const baseName = String(file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${baseName}.webp`, {
      type: 'image/webp',
      lastModified: file.lastModified || Date.now()
    });
  } catch {
    return file;
  } finally {
    try { bitmap?.close?.(); } catch { /* ignore */ }
  }
}

async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { /* fall back to <img> */ }
  }
  return await new Promise((resolve, reject) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image-decode-failed')); };
    image.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    if (typeof canvas.toBlob !== 'function') { resolve(null); return; }
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

/* ---------------- Video compression ---------------- */

const VIDEO_MAX_DIMENSION = 1280;
const VIDEO_FPS = 30;
const VIDEO_AUDIO_BPS = 96_000;

/** Whether this browser can transcode video with MediaRecorder + canvas. */
export function canCompressVideo() {
  return typeof window !== 'undefined'
    && typeof MediaRecorder !== 'undefined'
    && typeof HTMLCanvasElement !== 'undefined'
    && typeof HTMLCanvasElement.prototype.captureStream === 'function';
}

/** True when a video is over the upload budget and would need shrinking. */
export function shouldCompressVideo(file) {
  return isVideoFile(file) && Number(file?.size) > MAX_VIDEO_UPLOAD_BYTES;
}

function pickVideoRecorderMime() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4'
  ];
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch { /* try next */ }
  }
  return '';
}

export function calculateVideoBitrates(duration, maxBytes, hasAudio) {
  const targetBps = Math.max(1, (maxBytes * 8 * 0.86) / duration);
  const audioBps = hasAudio ? Math.min(VIDEO_AUDIO_BPS, Math.floor(targetBps * 0.12)) : 0;
  const videoBps = Math.max(1_000, Math.min(8_000_000, Math.floor(targetBps - audioBps)));
  return { audioBps, videoBps };
}

/**
 * Re-encode an oversized video in real time (canvas + MediaRecorder) so it
 * fits the upload budget. The target bitrate is derived from the video's
 * duration, so a long clip is squeezed harder than a short one.
 *
 * The source plays through once; `onProgress(ratio)` reports 0..1 and the
 * optional AbortSignal cancels immediately. Returns the original file when
 * compression is unsupported, fails, or would not make it smaller.
 */
export async function compressVideo(file, { maxBytes = MAX_VIDEO_UPLOAD_BYTES, onProgress = null, signal = null } = {}) {
  if (!shouldCompressVideo(file)) return file;
  if (!canCompressVideo()) throw new Error('video-compression-unsupported');
  const mimeType = pickVideoRecorderMime();
  if (!mimeType) throw new Error('video-compression-unsupported');
  if (signal?.aborted) throw abortError();

  const sourceUrl = URL.createObjectURL(file);
  const video = document.createElement('video');
  let recorder = null;
  let raf = null;
  let canvasStream = null;
  let aborted = false;
  let abortReject = null;
  const abortPromise = new Promise((_, reject) => { abortReject = reject; });
  abortPromise.catch(() => { /* rejection is consumed by the race below */ });
  const onAbort = () => {
    aborted = true;
    try { video.pause(); } catch { /* ignore */ }
    try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
    abortReject?.(abortError());
  };

  try {
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = true;
    video.src = sourceUrl;
    signal?.addEventListener('abort', onAbort, { once: true });

    await new Promise((resolve, reject) => {
      const onLoaded = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('video-decode-failed')); };
      const cleanup = () => {
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onError);
      };
      video.addEventListener('loadedmetadata', onLoaded, { once: true });
      video.addEventListener('error', onError, { once: true });
    });
    if (aborted || signal?.aborted) throw abortError();

    const duration = Number(video.duration);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('video-decode-failed');

    const sourceWidth = video.videoWidth || VIDEO_MAX_DIMENSION;
    const sourceHeight = video.videoHeight || Math.round(VIDEO_MAX_DIMENSION * 9 / 16);
    const scale = Math.min(1, VIDEO_MAX_DIMENSION / Math.max(sourceWidth, sourceHeight));
    const width = Math.max(2, Math.round((sourceWidth * scale) / 2) * 2);
    const height = Math.max(2, Math.round((sourceHeight * scale) / 2) * 2);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('video-compression-unsupported');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    let audioTracks = [];
    try {
      const captured = typeof video.captureStream === 'function' ? video.captureStream() : null;
      if (captured) audioTracks = captured.getAudioTracks();
    } catch { audioTracks = []; }
    // Keep audio and video inside one shared bitrate budget, including for
    // long clips where fixed minimum bitrates would exceed the file-size cap.
    const { audioBps, videoBps } = calculateVideoBitrates(duration, maxBytes, audioTracks.length > 0);

    canvasStream = canvas.captureStream(VIDEO_FPS);
    const stream = new MediaStream([...canvasStream.getVideoTracks(), ...audioTracks]);
    const options = { mimeType, videoBitsPerSecond: videoBps };
    if (audioBps) options.audioBitsPerSecond = audioBps;
    try {
      recorder = new MediaRecorder(stream, options);
    } catch {
      recorder = new MediaRecorder(stream, { mimeType });
    }

    const chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    const stopped = new Promise((resolve, reject) => {
      recorder.addEventListener('stop', () => resolve(), { once: true });
      recorder.addEventListener('error', (event) => reject(event?.error || new Error('video-recorder-failed')), { once: true });
    });

    const drawFrame = () => {
      if (aborted) return;
      try { context.drawImage(video, 0, 0, width, height); } catch { /* frame not ready */ }
      if (duration > 0) onProgress?.(Math.min(0.99, video.currentTime / duration));
      raf = requestAnimationFrame(drawFrame);
    };

    const ended = new Promise((resolve) => {
      video.addEventListener('ended', resolve, { once: true });
    });
    recorder.start(1000);
    drawFrame();
    try {
      await video.play();
    } catch (error) {
      throw error || new Error('video-play-failed');
    }
    await Promise.race([ended, abortPromise]);
    if (aborted || signal?.aborted) throw abortError();
    try { recorder.stop(); } catch { /* already stopping */ }
    await stopped;

    const type = String(mimeType).split(';')[0] || 'video/webm';
    const blob = new Blob(chunks, { type });
    if (!blob.size) throw new Error('video-compression-failed');
    onProgress?.(1);
    const extension = type === 'video/mp4' ? '.mp4' : '.webm';
    const baseName = String(file.name || 'video').replace(/\.[^.]+$/, '') || 'video';
    const compressed = new File([blob], `${baseName}${extension}`, {
      type,
      lastModified: file.lastModified || Date.now()
    });
    return compressed.size < file.size ? compressed : file;
  } finally {
    if (raf) { try { cancelAnimationFrame(raf); } catch { /* ignore */ } }
    signal?.removeEventListener?.('abort', onAbort);
    try { video.pause(); } catch { /* ignore */ }
    try { canvasStream?.getTracks?.().forEach((track) => track.stop()); } catch { /* ignore */ }
    try { URL.revokeObjectURL(sourceUrl); } catch { /* ignore */ }
  }
}

/**
 * POST FormData with upload progress. Resolves { ok, status, data }.
 * Rejects with AbortError when the caller aborts, or a network/timeout error.
 */
export function uploadFormData(url, { formData, headers = {}, signal = null, onProgress = null, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      try { xhr.abort(); } catch { /* ignore */ }
      finish(reject, abortError());
    };

    xhr.open('POST', url, true);
    for (const [key, value] of Object.entries(headers)) {
      try { xhr.setRequestHeader(key, value); } catch { /* forbidden header */ }
    }
    if (timeoutMs > 0) xhr.timeout = timeoutMs;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { data = {}; }
      finish(resolve, { ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, data });
    };
    xhr.onerror = () => finish(reject, new Error('network-error'));
    xhr.ontimeout = () => finish(reject, new Error('timeout'));
    xhr.onabort = () => finish(reject, abortError());

    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      xhr.send(formData);
    } catch (error) {
      finish(reject, error);
    }
  });
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Renders the upload queue above the composer.
 * Labels may be strings or functions (so language changes stay live).
 */
export function createUploadBar(container, { cancelLabel } = {}) {
  const items = new Map();
  let sequence = 0;

  function label(value) {
    return typeof value === 'function' ? value() : String(value || '');
  }

  function sync() {
    if (container) container.hidden = items.size === 0;
  }

  function remove(id) {
    const item = items.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    item.node.remove();
    items.delete(id);
    sync();
  }

  function add({ name, size = 0, onCancel = null } = {}) {
    const id = `upload-${Date.now()}-${sequence += 1}`;
    const node = document.createElement('div');
    node.className = 'upload-item';
    node.dataset.uploadId = id;

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon upload-item-icon');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-paperclip');
    icon.append(use);

    const body = document.createElement('div');
    body.className = 'upload-item-body';
    const head = document.createElement('div');
    head.className = 'upload-item-head';
    const nameNode = document.createElement('span');
    nameNode.className = 'upload-item-name';
    nameNode.textContent = String(name || '');
    nameNode.title = String(name || '');
    const sizeNode = document.createElement('span');
    sizeNode.className = 'upload-item-size';
    sizeNode.textContent = formatUploadBytes(size);
    head.append(nameNode, sizeNode);

    const status = document.createElement('span');
    status.className = 'upload-item-status';

    const track = document.createElement('div');
    track.className = 'upload-item-track';
    const fill = document.createElement('div');
    fill.className = 'upload-item-fill';
    track.append(fill);

    body.append(head, track, status);

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'upload-item-cancel';
    cancel.title = label(cancelLabel) || 'Cancel';
    cancel.setAttribute('aria-label', label(cancelLabel) || 'Cancel');
    cancel.append(document.createTextNode('×'));

    node.append(icon, body, cancel);
    container?.append(node);
    const item = { node, fill, status, cancel, timer: null, cancelFn: typeof onCancel === 'function' ? onCancel : null };
    items.set(id, item);
    cancel.addEventListener('click', () => {
      const fn = items.get(id)?.cancelFn;
      if (fn) fn();
      else remove(id);
    });
    sync();
    return id;
  }

  function setStatus(id, text) {
    const item = items.get(id);
    if (!item) return;
    item.status.textContent = text || '';
  }

  function setProgress(id, ratio) {
    const item = items.get(id);
    if (!item) return;
    const value = Math.max(0, Math.min(1, Number(ratio) || 0));
    item.fill.style.width = `${Math.round(value * 100)}%`;
  }

  function setCancelHandler(id, fn) {
    const item = items.get(id);
    if (item && typeof fn === 'function') item.cancelFn = fn;
  }

  function finish(id, text = '', ok = true) {
    const item = items.get(id);
    if (!item) return;
    item.cancel.remove();
    item.cancelFn = null;
    setProgress(id, 1);
    setStatus(id, text);
    item.node.classList.add(ok ? 'is-done' : 'is-failed');
    item.timer = setTimeout(() => remove(id), ok ? 2200 : 4200);
  }

  return { add, setStatus, setProgress, setCancelHandler, finish, remove };
}
