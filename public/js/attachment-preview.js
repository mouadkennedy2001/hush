// In-chat preview for text-like attachments (.txt/.md/.csv/.html/.json/.log).
//
// The file is fetched lazily only when the user asks for a preview, decoded
// as UTF-8 and inserted with textContent — so uploaded HTML is shown as
// source, never parsed or executed. A copy-link action makes the original
// upload URL easy to share.
import { MAX_TEXT_PREVIEW_BYTES } from './upload-utils.js';

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function icon(href) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', href);
  svg.append(use);
  return svg;
}

function formatBytes(size) {
  const value = Number(size);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function label(t, key, fallback) {
  try {
    const value = t?.(key);
    return value && value !== key ? value : fallback;
  } catch {
    return fallback;
  }
}

/** Only same-origin uploads can be copied/shared as absolute links. */
export function isShareableUploadUrl(url) {
  return typeof url === 'string'
    && url.startsWith('/uploads/')
    && !url.includes('..')
    && !url.includes('\\');
}

export async function copyTextToClipboard(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch { /* fall back below */ }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Build a file card with an optional "Preview" toggle and "Copy link".
 * `t` is the page translator; `shareable` false for decrypted blob URLs.
 */
export function createTextAttachmentPreview({ url, name, size, t, shareable = true }) {
  const group = el('div', 'file-card-group');

  const card = el('a', 'file-card');
  card.href = url;
  card.download = name;
  const text = el('span', 'file-card-text');
  text.append(
    el('span', 'file-card-name', name),
    el('span', 'file-card-size', formatBytes(size) || label(t, 'upload.download', 'Download'))
  );
  card.append(icon('#i-file'), text);

  const actions = el('div', 'file-card-actions');
  const preview = el('button', 'file-card-btn', label(t, 'upload.preview', 'Preview'));
  preview.type = 'button';
  preview.setAttribute('aria-expanded', 'false');
  actions.append(preview);

  let copy = null;
  if (shareable && isShareableUploadUrl(url)) {
    copy = el('button', 'file-card-btn', label(t, 'upload.copyLink', 'Copy link'));
    copy.type = 'button';
    actions.append(copy);
  }

  const pre = el('pre', 'file-text-preview');
  pre.hidden = true;
  pre.tabIndex = 0;

  let loaded = false;
  let loading = false;
  const setOpen = (open) => {
    pre.hidden = !open;
    preview.textContent = label(t, open ? 'upload.hidePreview' : 'upload.preview', open ? 'Hide preview' : 'Preview');
    preview.setAttribute('aria-expanded', String(open));
  };

  preview.addEventListener('click', async () => {
    if (!pre.hidden) { setOpen(false); return; }
    setOpen(true);
    if (loaded || loading) return;
    loading = true;
    pre.textContent = label(t, 'upload.previewLoading', 'Loading preview…');
    try {
      const response = await fetch(url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error('preview-fetch-failed');
      const buffer = await response.arrayBuffer();
      const truncated = buffer.byteLength > MAX_TEXT_PREVIEW_BYTES;
      const slice = truncated ? buffer.slice(0, MAX_TEXT_PREVIEW_BYTES) : buffer;
      // Decode defensively: a file that is not valid UTF-8 still previews
      // (replacement characters) instead of failing the whole card.
      let content = new TextDecoder('utf-8').decode(slice);
      if (truncated) content += `\n\n${label(t, 'upload.previewTruncated', 'Preview truncated.')}`;
      pre.textContent = content;
      loaded = true;
    } catch {
      pre.textContent = label(t, 'upload.previewFailed', 'Could not load preview.');
    } finally {
      loading = false;
    }
  });

  if (copy) {
    copy.addEventListener('click', async () => {
      const absolute = new URL(url, window.location.origin).href;
      const ok = await copyTextToClipboard(absolute);
      copy.textContent = label(t, ok ? 'upload.linkCopied' : 'upload.copyFailed', ok ? 'Link copied' : 'Copy failed');
      window.setTimeout(() => { copy.textContent = label(t, 'upload.copyLink', 'Copy link'); }, 1800);
    });
  }

  group.append(card, actions, pre);
  return group;
}
