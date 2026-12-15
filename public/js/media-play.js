/**
 * Shared `/play` playback stage for rooms + servers (v15.3).
 *
 * Three kinds of source:
 * - YouTube: a synchronized youtube-nocookie iframe. Everyone in the scope
 *   loads the same embed at the same offset (startedAt), and play/pause/seek
 *   controls are relayed by the server so the room watches together. A
 *   YouTube iframe can never become a WebRTC track (CORS/DRM), so this is
 *   the only honest way to "play YouTube for everyone".
 * - Uploaded/direct video, image or GIF: the requester publishes it AS
 *   THEIR CAMERA through the SFU (or mesh fallback) — a <video> via
 *   captureStream(), an image/GIF via a repainted <canvas> — including the
 *   file's audio track. Everyone else also gets a synchronized local panel
 *   that mutes itself once the camera stream arrives, so playback still
 *   works when the publisher is not in voice.
 * - Audio files: synchronized local playback + the publisher's audio track
 *   is published as the play-audio producer.
 *
 * All DOM here is built with createElement/textContent only.
 */

export function parseYouTubeId(value) {
  const raw = String(value ?? '');
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  const host = url.hostname.toLowerCase();
  const isYoutube = host === 'youtu.be'
    || host === 'youtube.com' || host.endsWith('.youtube.com')
    || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
  if (!isYoutube) return '';
  const candidate = host === 'youtu.be'
    ? url.pathname.split('/').filter(Boolean)[0]
    : (url.searchParams.get('v')
      || url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,})/)?.[1]
      || '');
  return /^[\w-]{6,20}$/.test(candidate || '') ? candidate : '';
}

function offsetSeconds(state, now = Date.now()) {
  return Math.max(0, (now - Number(state?.startedAt || now)) / 1000);
}

/**
 * Only same-origin paths and https: URLs may become media sources
 * (v15.23 review): a relayed play state must never point a <video>/<img>
 * at javascript:/data: or cleartext http: URLs. Defense-in-depth — the
 * server validates play attachments too, but clients should not trust
 * relayed state blindly.
 */
export function safeMediaUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  try {
    return new URL(raw).protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

export class MediaPlaybackController {
  constructor({
    panel = null,
    titleEl = null,
    byEl = null,
    bodyEl = null,
    closeBtn = null,
    controlsEl = null,
    getSelfId = () => null,
    getSelfName = () => '',
    getMesh = () => null,
    getChannelId = () => '',
    emitStop = () => {},
    emitControl = () => {},
    translate = (key) => key,
    onStateChange = () => {}
  } = {}) {
    this.panel = panel;
    this.titleEl = titleEl;
    this.byEl = byEl;
    this.bodyEl = bodyEl;
    this.controlsEl = controlsEl;
    this.getSelfId = getSelfId;
    this.getSelfName = getSelfName;
    this.getMesh = getMesh;
    this.getChannelId = getChannelId;
    this.emitStop = emitStop;
    this.emitControl = emitControl;
    this.translate = translate;
    this.onStateChange = onStateChange;

    this.current = null; // { state, kind, mediaEl, iframe, published }
    this._raf = 0;
    this._timers = new Set();
    this._closeHandler = () => this.stop({ broadcast: true });
    this.closeBtn = closeBtn;
    if (this.closeBtn) this.closeBtn.addEventListener('click', this._closeHandler);
    this._buildControls();
  }

  _later(fn, ms) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, ms);
    this._timers.add(timer);
    return timer;
  }

  _buildControls() {
    if (!this.controlsEl) return;
    this.controlsEl.replaceChildren();
    const make = (label, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'media-stage-control';
      button.textContent = label;
      button.addEventListener('click', () => this.emitControl({ action, position: this._currentPosition() }));
      return button;
    };
    this.controlsEl.replaceChildren(
      make(this.translate('play.pause'), 'pause'),
      make(this.translate('play.resume'), 'play'),
      make(this.translate('play.back10'), 'back'),
      make(this.translate('play.forward10'), 'forward')
    );
  }

  _currentPosition() {
    if (!this.current) return 0;
    return offsetSeconds(this.current.state);
  }

  /** Relayed control from another participant. */
  onControl(control = {}) {
    if (!this.current) return;
    const { action } = control;
    const position = Number(control.position) || 0;
    const applyToVideo = (media) => {
      if (!media) return;
      if (action === 'play') media.play?.().catch(() => {});
      else if (action === 'pause') media.pause?.();
      else if (action === 'seek' && Number.isFinite(position)) media.currentTime = Math.max(0, position);
      else if (action === 'back') media.currentTime = Math.max(0, (media.currentTime || 0) - 10);
      else if (action === 'forward') media.currentTime = (media.currentTime || 0) + 10;
    };
    if (this.current.iframe?.contentWindow) {
      const funcs = { play: 'playVideo', pause: 'pauseVideo' };
      if (funcs[action]) {
        this.current.iframe.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: funcs[action], args: '' }),
          'https://www.youtube-nocookie.com'
        );
      } else if ((action === 'back' || action === 'forward' || action === 'seek')) {
        const delta = action === 'back' ? -10 : action === 'forward' ? 10 : 0;
        const target = action === 'seek' ? position : Math.max(0, this._currentPosition() + delta);
        this.current.iframe.contentWindow.postMessage(
          JSON.stringify({ event: 'command', func: 'seekTo', args: [target, true] }),
          'https://www.youtube-nocookie.com'
        );
      }
      return;
    }
    applyToVideo(this.current.mediaEl);
  }

  _isSelfPublisher(state) {
    const selfId = this.getSelfId();
    if (selfId && state.bySocketId) return state.bySocketId === selfId;
    const selfName = this.getSelfName();
    return Boolean(selfName && state.byName && state.byName === selfName);
  }

  handlePlay(state) {
    if (!state || typeof state !== 'object' || !state.id || !state.url) return;
    // Server plays are scoped to one text channel; ignore other channels.
    if (state.channelId && this.getChannelId() && state.channelId !== this.getChannelId()) return;
    if (this.current?.state?.id === state.id) return;
    // Stale state replayed from history must not autoplay old videos.
    if (Date.now() - Number(state.startedAt || 0) > 4 * 60 * 60 * 1000) return;
    // v15.23 review: non-YouTube sources must pass the scheme allowlist.
    if (state.kind !== 'youtube' && !safeMediaUrl(state.url)) return;
    this._teardown(false);
    const isPublisher = this._isSelfPublisher(state);
    this.current = { state, isPublisher, mediaEl: null, iframe: null, published: false, canvasStream: null };
    if (this.panel) this.panel.hidden = false;
    if (this.titleEl) this.titleEl.textContent = state.name || state.url || this.translate('play.title');
    if (this.byEl) this.byEl.textContent = state.byName ? `${this.translate('play.by')} ${state.byName}` : '';
    if (this.controlsEl) this.controlsEl.hidden = state.kind !== 'youtube';
    try { this.onStateChange?.(state); } catch { /* ignore */ }

    if (state.kind === 'youtube') this._showYouTube(state);
    else if (state.kind === 'image') this._showImage(state);
    else this._showMedia(state);
  }

  handleStop(payload = {}) {
    if (!this.current) return;
    if (payload.id && this.current.state.id !== payload.id) return;
    this._teardown(false);
  }

  stop({ broadcast = false } = {}) {
    const had = this.current;
    this._teardown(true);
    if (broadcast && had) {
      try { this.emitStop({ id: had.state.id, channelId: had.state.channelId || '' }); } catch { /* ignore */ }
    }
  }

  _showYouTube(state) {
    if (!this.bodyEl) return;
    // v15.24 review: a relayed state must not smuggle an arbitrary
    // youtubeId — validate the id shape (same rule parseYouTubeId uses)
    // and sandbox the embed to the minimum YouTube playback needs.
    const candidate = /^[\w-]{6,20}$/.test(String(state.youtubeId || '')) ? state.youtubeId : parseYouTubeId(state.url);
    if (!candidate) return;
    const id = candidate;
    const iframe = document.createElement('iframe');
    iframe.className = 'media-stage-frame';
    iframe.title = state.name || 'YouTube';
    iframe.allow = 'accelerometer; autoplay; encrypted-media; picture-in-picture; fullscreen';
    iframe.sandbox = 'allow-scripts allow-same-origin allow-presentation allow-popups';
    iframe.allowFullscreen = true;
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    const start = Math.floor(offsetSeconds(state));
    iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&start=${start}&rel=0&modestbranding=1&enablejsapi=1`;
    this.bodyEl.replaceChildren(iframe);
    if (this.current) this.current.iframe = iframe;
  }

  _showMedia(state) {
    if (!this.bodyEl) return;
    const isAudio = state.kind === 'audio';
    const media = document.createElement(isAudio ? 'audio' : 'video');
    media.className = 'media-stage-media';
    media.src = safeMediaUrl(state.url);
    media.referrerPolicy = 'no-referrer';
    media.controls = true;
    media.playsInline = true;
    media.preload = 'auto';
    if (this.current?.isPublisher) media.volume = 0;
    this.bodyEl.replaceChildren(media);
    if (this.current) this.current.mediaEl = media;

    const startAtOffset = () => {
      const offset = offsetSeconds(state);
      if (Number.isFinite(media.duration) && media.duration > 0 && offset >= media.duration - 0.5) {
        if (this.current?.isPublisher) this.stop({ broadcast: true });
        return;
      }
      if (offset > 0.5) {
        try { media.currentTime = Math.min(offset, (media.duration || offset + 1) - 0.25); } catch { /* ignore */ }
      }
      media.play?.().catch(() => {});
      if (this.current?.isPublisher) this._publishFromElement(media);
      else this._muteWhenCameraArrives(state, media);
    };
    if (media.readyState >= 1) startAtOffset();
    else media.addEventListener('loadedmetadata', startAtOffset, { once: true });
    media.addEventListener('ended', () => {
      if (this.current?.isPublisher) this.stop({ broadcast: true });
    });
  }

  _showImage(state) {
    if (!this.bodyEl) return;
    const img = document.createElement('img');
    img.className = 'media-stage-media';
    // crossOrigin must be set before src for the canvas publish path (CORS).
    if (this.current?.isPublisher) img.crossOrigin = 'anonymous';
    img.src = safeMediaUrl(state.url);
    img.referrerPolicy = 'no-referrer';
    img.alt = state.name || '';
    this.bodyEl.replaceChildren(img);
    if (this.current) this.current.mediaEl = img;
    if (this.current?.isPublisher) {
      img.crossOrigin = 'anonymous';
      const publish = () => { this._publishFromImage(img); };
      if (img.complete && img.naturalWidth) publish();
      else img.addEventListener('load', publish, { once: true });
    }
  }

  async _publishFromElement(media) {
    const mesh = this.getMesh?.();
    if (!mesh || !this.current) return;
    try {
      const stream = typeof media.captureStream === 'function' ? media.captureStream() : null;
      const videoTrack = stream?.getVideoTracks?.()[0] || null;
      const audioTrack = stream?.getAudioTracks?.()[0] || null;
      if (!videoTrack && !audioTrack) return;
      this.current.published = await mesh.publishPlayStream({ videoTrack, audioTrack });
    } catch {
      this.current.published = false;
    }
  }

  _publishFromImage(img) {
    const mesh = this.getMesh?.();
    if (!mesh || !this.current || typeof document === 'undefined') return;
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 1280 / Math.max(1, img.naturalWidth || 1));
      canvas.width = Math.max(2, Math.round((img.naturalWidth || 640) * scale));
      canvas.height = Math.max(2, Math.round((img.naturalHeight || 360) * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const draw = () => {
        try {
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        } catch { /* tainted canvas: captureStream below still yields frames or fails soft */ }
      };
      draw();
      const stream = typeof canvas.captureStream === 'function' ? canvas.captureStream(30) : null;
      const videoTrack = stream?.getVideoTracks?.()[0] || null;
      if (!videoTrack) return;
      this.current.canvasStream = stream;
      const loop = () => {
        draw();
        this._raf = requestAnimationFrame(loop);
      };
      this._raf = requestAnimationFrame(loop);
      this.getMesh()?.publishPlayStream({ videoTrack, audioTrack: null })
        .then((ok) => { if (this.current) this.current.published = Boolean(ok); })
        .catch(() => {});
    } catch { /* local panel still shows the image */ }
  }

  _muteWhenCameraArrives(state, media) {
    // If the publisher successfully puts the file on their camera, the
    // WebRTC audio must be the only sound — mute the local panel copy.
    const check = () => {
      if (!this.current || this.current.state.id !== state.id) return;
      const mesh = this.getMesh?.();
      const remote = state.bySocketId ? mesh?.getRemoteStream?.(state.bySocketId, 'camera') : null;
      if (remote?.getVideoTracks?.().some((track) => track.readyState === 'live')) {
        media.muted = true;
        media.volume = 0;
        return;
      }
      this._later(check, 1500);
    };
    this._later(check, 1500);
  }

  _teardown(stopPublishing) {
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    const current = this.current;
    this.current = null;
    if (current?.published || stopPublishing) {
      try { this.getMesh?.()?.stopPlayMedia?.(); } catch { /* ignore */ }
    }
    // Releasing the canvas stream also stops its tracks cleanly.
    try {
      current?.canvasStream?.getTracks?.().forEach((track) => { try { track.stop(); } catch { /* ignore */ } });
    } catch { /* ignore */ }
    if (this.bodyEl) this.bodyEl.replaceChildren();
    if (this.panel) this.panel.hidden = true;
    try { this.onStateChange?.(null); } catch { /* ignore */ }
  }

  get isActive() {
    return Boolean(this.current);
  }

  dispose() {
    this._teardown(true);
    if (this.closeBtn && this._closeHandler) {
      this.closeBtn.removeEventListener('click', this._closeHandler);
    }
  }
}

export default MediaPlaybackController;
