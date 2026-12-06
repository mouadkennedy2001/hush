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

export const UPLOAD_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif',
  '.pdf', '.txt', '.md', '.csv',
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
