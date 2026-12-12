import { MicFx, loadMicSettings, saveMicSettings } from './mic-fx.js';
import { createMicEnhancer } from './mic-enhancer.js';
import { getIceServers } from '../ice.js';
import { Device } from '../vendor/mediasoup-client.js';

const CHANNEL_KINDS = {
  media: ['audio', 'camera'],
  screen: ['screen']
};

const AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true
};

function audioConstraintsFrom(settings) {
  return {
    echoCancellation: Boolean(settings.echoCancellation),
    noiseSuppression: Boolean(settings.noiseSuppression),
    autoGainControl: Boolean(settings.autoGainControl),
    ...(settings.deviceId ? { deviceId: { exact: settings.deviceId } } : {})
  };
}

const NATIVE_MIC_KEYS = ['echoCancellation', 'noiseSuppression', 'autoGainControl', 'deviceId'];

const VIDEO_CONSTRAINTS = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 24, max: 30 },
  facingMode: 'user'
};

/**
 * True only when a stream actually has frames to show. A WebRTC receiver
 * track exists ('live') before the first frame arrives but is `muted` —
 * treating it as video rendered a blank white tile (error/ screenshot).
 * `muted` is the spec signal for "no frames yet"; videoWidth can lag
 * behind it, so it must NOT gate rendering (it stuck the room screen
 * stage on "Waiting…" forever while the server, which never checked it,
 * played fine).
 */
export function streamHasVideo(stream) {
  if (!stream || typeof stream.getVideoTracks !== 'function') return false;
  return stream.getVideoTracks().some(
    (track) => track.readyState === 'live' && !track.muted
  );
}

function friendlyMediaError(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'media.permission';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'media.notFound';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'media.busy';
    case 'OverconstrainedError':
      return 'media.overconstrained';
    default:
      return 'media.generic';
  }
}

/**
 * One RTCPeerConnection pair per remote participant:
 *   media  — microphone + camera (pre-negotiated, sendrecv)
 *   screen — screen share       (pre-negotiated, sendrecv)
 *
 * Both channels pre-create their transceivers so mic, camera, and screen can
 * be switched on later with replaceTrack() and no renegotiation.
 */
export class MediaMesh {
  constructor({ socket, onChange, onSpeaking, onError, audioContainer, translate }) {
    this.socket = socket;
    this.onChange = onChange ?? (() => {});
    this.onSpeaking = onSpeaking ?? (() => {});
    this.onError = onError ?? (() => {});
    this.audioContainer = audioContainer ?? document.body;
    this.translate = translate ?? ((key) => key);

    this.peers = new Map();
    this.tracks = { audio: null, camera: null, screen: null };
    this.localStreams = {
      audio: new MediaStream(),
      camera: new MediaStream(),
      screen: new MediaStream()
    };
    this.monitors = new Map();
    this.audioContext = null;
    // Per-peer playback volume (0 = muted, 1 = 100%, 2 = 200% boost).
    // Values above 1 need a WebAudio GainNode — an <audio> element caps
    // at 1.0. Keyed by peer socket id; the room layer persists them.
    this.peerVolumes = new Map();
    this.peerAudio = new Map(); // peerId -> { source, gain }
    this.masterVolume = 1; // global speaker slider (0..1)
    this.deafened = false;
    this._monitorStreams = new Map(); // monitor key -> stream
    this.micSettings = loadMicSettings();
    this.micFx = null;
    this.micEnhancer = null; // mic_ev2 second stage (STFT suppressor) — fail-safe
    this.rawAudioTrack = null;
    this.processedAudioTrack = null;
    this._switchingMic = false;
    // Front ("user") or rear ("environment") camera on phones.
    this.facingMode = VIDEO_CONSTRAINTS.facingMode;

    // ---- SFU (mediasoup) transport, v15.3 ----
    // Preferred path: one producer per track to the server SFU, one
    // consumer per remote track. The mesh below stays as a fallback when
    // the server has no SFU (or joining it fails), so old servers and
    // exotic networks keep working exactly as before.
    this.sfuDevice = null;
    this.sfuSendTransport = null;
    this.sfuRecvTransport = null;
    this.sfuMode = false;
    this.sfuProducers = new Map(); // slot -> Producer
    this.sfuConsumers = new Map(); // producerId -> { peerId, consumer, slot }
    this.sfuStreams = new Map(); // peerId -> { audio, camera, screen } MediaStreams
    this._sfuJoinPromise = null;
    this._sfuLastFailAt = 0;
    this._sfuWasConnected = false;
    // /play publishing state: the played file rides the camera slot (and a
    // playAudio producer for its sound) until stopPlayMedia() restores the
    // real camera/mic producers.
    this.play = {
      active: false,
      videoTrack: null,
      audioTrack: null,
      savedCameraTrack: null,
      savedAudioTrack: null,
      meshReplaced: false
    };

    this.#bindSignaling();
    this.#bindSfuSignaling();
  }

  /* ---------------- Public media controls ---------------- */

  async init({ mic, camera }) {
    this.resumeAudio();
    if (!mic && !camera) return { warning: null };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: mic ? audioConstraintsFrom(this.micSettings) : false,
        video: camera ? VIDEO_CONSTRAINTS : false
      });
      await this.#adoptStream(stream);
      return { warning: null };
    } catch (error) {
      if (mic && camera) {
        try {
          const audioOnly = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraintsFrom(this.micSettings)
          });
          await this.#adoptStream(audioOnly);
          return { warning: this.translate('media.cameraOnlyWarning') };
        } catch (secondError) {
          return { warning: this.translate(friendlyMediaError(secondError)) };
        }
      }
      return { warning: this.translate(friendlyMediaError(error)) };
    }
  }

  async enableMic() {
    if (this.tracks.audio) return true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraintsFrom(this.micSettings)
      });
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('no-audio-track');
      await this.#attachAudioTrack(track);
      this.onChange(null, 'audio');
      this.resumeAudio();
      return true;
    } catch (error) {
      this.onError(this.translate(friendlyMediaError(error)));
      return false;
    }
  }

  disableMic() {
    if (!this.tracks.audio && !this.rawAudioTrack) return;
    this.#stopAudioPipeline();
    if (this.tracks.audio) this.#setTrack('audio', null);
    this.onChange(null, 'audio');
  }

  async enableCamera() {
    if (this.tracks.camera) return true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { ...VIDEO_CONSTRAINTS, facingMode: this.facingMode }
      });
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error('no-video-track');
      this.#watchTrack(track, 'camera');
      this.#setTrack('camera', track);
      this.onChange(null, 'camera');
      return true;
    } catch (error) {
      this.onError(this.translate(friendlyMediaError(error)));
      return false;
    }
  }

  /**
   * Switch between the front and rear cameras on a phone. Re-acquires the
   * camera track and swaps it on every peer (replaceTrack, no renegotiation).
   * Desktops with a single webcam simply keep the same device.
   */
  async flipCamera() {
    if (!this.tracks.camera) return false;
    const next = this.facingMode === 'user' ? 'environment' : 'user';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { ...VIDEO_CONSTRAINTS, facingMode: next }
      });
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error('no-video-track');
      this.facingMode = next;
      this.#watchTrack(track, 'camera');
      this.#setTrack('camera', track);
      this.onChange(null, 'camera');
      return true;
    } catch (error) {
      this.onError(this.translate(friendlyMediaError(error)));
      return false;
    }
  }

  disableCamera() {
    if (!this.tracks.camera) return;
    this.#setTrack('camera', null);
    this.onChange(null, 'camera');
  }

  async startScreen() {
    if (this.tracks.screen) return true;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.onError(this.translate('media.screenUnavailable'));
      return false;
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 20, max: 30 } },
        audio: false
      });
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error('no-display-track');
      track.addEventListener('ended', () => this.stopScreen(), { once: true });
      this.#setTrack('screen', track);
      this.onChange(null, 'screen');
      return true;
    } catch (error) {
      if (error?.name !== 'NotAllowedError' && error?.name !== 'AbortError') {
        this.onError(this.translate('media.screenStartFailed'));
      }
      return false;
    }
  }

  stopScreen() {
    if (!this.tracks.screen) return;
    this.#setTrack('screen', null);
    this.onChange(null, 'screen');
  }

  resumeAudio() {
    const context = this.#ensureAudioContext();
    if (context && context.state === 'suspended') {
      context.resume().catch(() => {});
    }
    // The mic processors own separate contexts — a suspended one sends
    // silence to peers. Resume them too (call this on every gesture).
    try { this.micFx?.resume?.(); } catch { /* ignore */ }
    for (const peer of this.peers.values()) {
      const media = peer.channels.media;
      if (media) this.#attachRemoteAudio(peer, media);
      peer.audioEl?.play?.().catch(() => {});
    }
    for (const [peerId, streams] of this.sfuStreams) {
      const peer = this.peers.get(peerId);
      if (peer) this.#attachRemoteAudio(peer, { name: 'media', streams: { audio: streams.audio } });
    }
  }

  /* ---------------- Per-peer + master volume ---------------- */

  _effectiveVolume(peerId) {
    if (this.deafened) return 0;
    const peerVol = this.peerVolumes.has(peerId) ? this.peerVolumes.get(peerId) : 1;
    return Math.max(0, peerVol) * this.masterVolume;
  }

  getPeerVolume(peerId) {
    return this.peerVolumes.has(peerId) ? this.peerVolumes.get(peerId) : 1;
  }

  setPeerVolume(peerId, value) {
    const volume = Math.min(2, Math.max(0, Number(value) || 0));
    this.peerVolumes.set(peerId, volume);
    const node = this.peerAudio.get(peerId);
    if (node?.gain) {
      const ctx = this.audioContext;
      try {
        if (ctx) node.gain.gain.setTargetAtTime(this._effectiveVolume(peerId), ctx.currentTime, 0.02);
        else node.gain.gain.value = this._effectiveVolume(peerId);
      } catch { /* ignore */ }
    }
    const peer = this.peers.get(peerId);
    if (peer?.audioEl) {
      peer.audioEl.dataset.peerVolume = String(volume);
      peer.audioEl.volume = Math.min(1, this._effectiveVolume(peerId));
      // If WebAudio gain-routing is active, the element must stay muted
      // (otherwise the peer is heard twice). Only toggle it on fallback.
      if (!peer.audioEl.dataset.gainRouted) {
        peer.audioEl.muted = this._effectiveVolume(peerId) === 0;
      }
    }
    return volume;
  }

  setMasterVolume(value) {
    this.masterVolume = Math.min(1, Math.max(0, Number(value) || 0));
    for (const [id, node] of this.peerAudio) {
      const ctx = this.audioContext;
      try {
        if (ctx) node.gain.gain.setTargetAtTime(this._effectiveVolume(id), ctx.currentTime, 0.02);
      } catch { /* ignore */ }
    }
    for (const [id, peer] of this.peers) {
      if (!peer.audioEl) continue;
      const effective = this._effectiveVolume(id);
      peer.audioEl.volume = Math.min(1, effective);
      // Fallback (non-gain-routed) elements must actually mute when the
      // effective volume is 0 (deafen / peer mute) — volume alone was
      // being reset back to 1 by the settings volume applier.
      if (!peer.audioEl.dataset.gainRouted) peer.audioEl.muted = effective === 0;
    }
  }

  setDeafened(value) {
    this.deafened = Boolean(value);
    this.setMasterVolume(this.masterVolume); // re-applies effective gain
    // Belt and braces: mute fallback elements directly so nothing can
    // un-silence them while deafened.
    if (this.deafened) {
      for (const peer of this.peers.values()) {
        if (peer.audioEl && !peer.audioEl.dataset.gainRouted) peer.audioEl.muted = true;
      }
    }
  }

  #teardownPeerAudio(peerId) {
    const node = this.peerAudio.get(peerId);
    if (!node) return;
    try { node.source.disconnect(); } catch { /* ignore */ }
    try { node.gain.disconnect(); } catch { /* ignore */ }
    this.peerAudio.delete(peerId);
  }

  /* ---------------- SFU (mediasoup) transport ---------------- */

  _emitAck(event, payload = {}, timeoutMs = 8000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; resolve(null); }
      }, timeoutMs);
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      try {
        const chained = this.socket.timeout?.(timeoutMs);
        if (typeof chained?.emitWithAck === 'function') {
          chained.emitWithAck(event, payload)
            .then((value) => finish(value))
            .catch(() => finish(null));
          return;
        }
      } catch { /* fall through to callback style */ }
      try {
        this.socket.emit(event, payload, (value) => finish(value));
      } catch {
        finish(null);
      }
    });
  }

  /**
   * Join the SFU for the current voice scope (the server derives the scope
   * from this socket's room/voice membership — the client never names it).
   * Resolves true when the SFU is live; false means "use the mesh".
   */
  async joinSfu({ force = false } = {}) {
    if (this._sfuJoinPromise) return this._sfuJoinPromise;
    if (this.sfuMode && !force) return true;
    // A forced join means the voice scope changed (channel switch,
    // reconnect, or the app just entered voice): the existing transports
    // belong to the old mediasoup router, so drop them and recreate.
    if (this.sfuMode && force) this.#closeSfuClient();
    if (!force && this._sfuLastFailAt && Date.now() - this._sfuLastFailAt < 15_000) return false;
    this._sfuJoinPromise = this.#joinSfuInner()
      .catch(() => false)
      .then((ok) => {
        if (!ok) this._sfuLastFailAt = Date.now();
        return ok;
      })
      .finally(() => {
        this._sfuJoinPromise = null;
      });
    return this._sfuJoinPromise;
  }

  async #joinSfuInner() {
    if (typeof Device !== 'function' || !this.socket?.connected) return false;
    const res = await this._emitAck('sfu:join', {}, 6000);
    if (!res?.ok || !res.rtpCapabilities) return false;
    const device = new Device();
    await device.load({ routerRtpCapabilities: res.rtpCapabilities });
    this.sfuDevice = device;
    try {
      await this.#createSfuTransport('send');
      await this.#createSfuTransport('recv');
    } catch {
      this.#closeSfuClient();
      return false;
    }
    this.sfuMode = true;
    for (const kind of ['audio', 'camera', 'screen']) {
      if (this.tracks[kind]) await this.#produceSlot(kind, this.tracks[kind]).catch(() => {});
    }
    if (this.play.active) {
      if (this.play.videoTrack) await this.#produceSlot('camera', this.play.videoTrack).catch(() => {});
      if (this.play.audioTrack) await this.#produceSlot('playAudio', this.play.audioTrack).catch(() => {});
    }
    // The server returns a FLAT producer list ({peerId, producerId, kind,
    // appData}); tolerate the older grouped shape too, just in case.
    for (const peer of (res.peers || [])) {
      if (peer?.producerId) {
        await this.#consumeProducer(peer.peerId, peer.producerId, peer.kind, peer.appData).catch(() => {});
      } else {
        for (const producer of (peer.producers || [])) {
          await this.#consumeProducer(peer.peerId, producer.producerId, producer.kind, producer.appData).catch(() => {});
        }
      }
    }
    return true;
  }

  async #createSfuTransport(direction) {
    const params = await this._emitAck('sfu:create-transport', { direction }, 8000);
    if (!params?.ok || !params.id) throw new Error('sfu-transport-failed');
    const { ok: _ok, ...transportParams } = params;
    const connect = async ({ dtlsParameters }, callback, errback) => {
      const res = await this._emitAck('sfu:connect-transport', { direction, dtlsParameters });
      if (res?.ok) callback();
      else errback(new Error('sfu-connect-failed'));
    };
    let transport;
    if (direction === 'send') {
      transport = this.sfuDevice.createSendTransport({
        ...transportParams,
        iceServers: transportParams.iceServers || [],
        produce: async ({ kind, rtpParameters, appData }, callback, errback) => {
          const res = await this._emitAck('sfu:produce', { kind, rtpParameters, appData });
          if (res?.ok && res.id) callback({ id: res.id });
          else errback(new Error('sfu-produce-failed'));
        },
        connect,
        produceData: (_params, callback, errback) => errback(new Error('unsupported')),
        connectData: (_params, callback, errback) => errback(new Error('unsupported'))
      });
      this.sfuSendTransport = transport;
    } else {
      transport = this.sfuDevice.createRecvTransport({
        ...transportParams,
        iceServers: transportParams.iceServers || [],
        connect
      });
      this.sfuRecvTransport = transport;
    }
    transport.on('@connectionstatechange', (state) => {
      if (state === 'failed' && direction === 'send') {
        // One dead transport must not poison future attempts forever.
        this._sfuLastFailAt = 0;
      }
    });
    return transport;
  }

  async #produceSlot(slot, track) {
    if (!this.sfuMode || !this.sfuSendTransport || !track) return null;
    const existing = this.sfuProducers.get(slot);
    if (existing && !existing.closed) {
      await existing.replaceTrack({ track });
      return existing;
    }
    const producer = await this.sfuSendTransport.produce({ track, appData: { slot } });
    this.sfuProducers.set(slot, producer);
    producer.on('transportclose', () => {
      if (this.sfuProducers.get(slot) === producer) this.sfuProducers.delete(slot);
    });
    return producer;
  }

  #closeSlotProducer(slot) {
    const producer = this.sfuProducers.get(slot);
    if (!producer) return;
    this.sfuProducers.delete(slot);
    try { producer.close(); } catch { /* ignore */ }
  }

  #sfuStreamsFor(peerId) {
    let streams = this.sfuStreams.get(peerId);
    if (!streams) {
      streams = { audio: new MediaStream(), camera: new MediaStream(), screen: new MediaStream() };
      this.sfuStreams.set(peerId, streams);
    }
    return streams;
  }

  #streamKindForSlot(slot, kind) {
    if (slot === 'screen') return 'screen';
    if (slot === 'camera' || slot === 'play') return 'camera';
    if (slot === 'audio' || slot === 'playAudio') return 'audio';
    return kind === 'video' ? 'camera' : 'audio';
  }

  async #consumeProducer(peerId, producerId, kind = null, appData = null) {
    if (!peerId || !producerId || !this.sfuDevice || !this.sfuRecvTransport) return;
    if (this.sfuConsumers.has(producerId)) return;
    const slot = appData?.slot || (kind === 'audio' ? 'audio' : 'camera');
    const res = await this._emitAck('sfu:consume', {
      producerId,
      rtpCapabilities: this.sfuDevice.rtpCapabilities
    });
    if (!res?.ok || !res.params || this.sfuConsumers.has(producerId)) return;
    const consumer = await this.sfuRecvTransport.consume(res.params);
    this.sfuConsumers.set(producerId, { peerId, consumer, slot });
    const streamKind = this.#streamKindForSlot(slot, consumer.kind);
    const peer = this.#ensurePeer(peerId);
    const streams = this.#sfuStreamsFor(peerId);
    const track = consumer.track;
    if (track && !streams[streamKind].getTracks().includes(track)) {
      streams[streamKind].addTrack(track);
    }
    consumer.on('transportclose', () => this.#removeSfuConsumer(producerId));
    consumer.on('producerclose', () => this.#removeSfuConsumer(producerId));
    await this._emitAck('sfu:resume-consumer', { consumerId: consumer.id }).catch(() => null);
    if (track) this.#watchMuted(track, () => this.onChange(peerId, streamKind));
    if (streamKind === 'audio') {
      this.#attachRemoteAudio(peer, { name: 'media', streams: { audio: streams.audio } });
    }
    this.onChange(peerId, streamKind);
  }

  #removeSfuConsumer(producerId) {
    const entry = this.sfuConsumers.get(producerId);
    if (!entry) return;
    this.sfuConsumers.delete(producerId);
    const streamKind = this.#streamKindForSlot(entry.slot, entry.consumer?.kind);
    const track = entry.consumer?.track;
    try { entry.consumer?.close(); } catch { /* ignore */ }
    const streams = this.sfuStreams.get(entry.peerId);
    if (streams && track) {
      try { streams[streamKind].removeTrack(track); } catch { /* ignore */ }
    }
    this.onChange(entry.peerId, streamKind);
  }

  #closeSfuClient() {
    for (const producer of this.sfuProducers.values()) {
      try { producer.close(); } catch { /* ignore */ }
    }
    this.sfuProducers.clear();
    for (const entry of this.sfuConsumers.values()) {
      try { entry.consumer?.close(); } catch { /* ignore */ }
    }
    this.sfuConsumers.clear();
    try { this.sfuSendTransport?.close(); } catch { /* ignore */ }
    try { this.sfuRecvTransport?.close(); } catch { /* ignore */ }
    this.sfuSendTransport = null;
    this.sfuRecvTransport = null;
    this.sfuDevice = null;
    this.sfuMode = false;
    this.sfuStreams.clear();
  }

  #bindSfuSignaling() {
    this.socket.on('sfu:new-producer', async (payload = {}) => {
      const { peerId, producerId, kind, appData } = payload || {};
      if (!peerId || !producerId) return;
      if (!this.sfuMode) {
        const ok = await this.joinSfu({ force: true }).catch(() => false);
        if (!ok) return;
      }
      await this.#consumeProducer(peerId, producerId, kind, appData).catch(() => {});
    });
    this.socket.on('sfu:producer-closed', (payload = {}) => {
      if (payload?.producerId) this.#removeSfuConsumer(payload.producerId);
    });
    this.socket.on('connect', () => {
      const reconnected = this._sfuWasConnected;
      this._sfuWasConnected = true;
      if (!reconnected) return;
      // Socket ids change across reconnects: the old SFU peer session is
      // dead server-side. Drop the client transports and re-join so fresh
      // producers/consumers are created for the tracks still on.
      const hadTracks = Boolean(this.tracks.audio || this.tracks.camera || this.tracks.screen || this.play.active);
      this.#closeSfuClient();
      this._sfuLastFailAt = 0;
      if (hadTracks) this.joinSfu({ force: true }).catch(() => {});
    });
  }

  /* ---------------- /play publishing (file as camera) ---------------- */

  isPlayingMedia() {
    return this.play.active;
  }

  /**
   * Publish a played file as this participant's camera (video track) plus
   * its sound (playAudio producer) through the SFU, or by swapping the
   * mesh senders when no SFU is available. The real camera/mic tracks are
   * remembered and restored by stopPlayMedia() — never stopped.
   */
  async publishPlayStream({ videoTrack = null, audioTrack = null } = {}) {
    if (this.play.active) this.stopPlayMedia();
    this.play = {
      active: true,
      videoTrack: videoTrack || null,
      audioTrack: audioTrack || null,
      savedCameraTrack: this.tracks.camera || null,
      savedAudioTrack: this.tracks.audio || null,
      meshReplaced: false
    };
    if (!this.sfuMode) await this.joinSfu({ force: true }).catch(() => false);
    if (this.sfuMode) {
      try {
        if (videoTrack) await this.#produceSlot('camera', videoTrack);
        if (audioTrack) await this.#produceSlot('playAudio', audioTrack);
        this.onChange(null, 'camera');
        return true;
      } catch { /* fall through to mesh */ }
    }
    let replaced = false;
    for (const peer of this.peers.values()) {
      const senders = peer.channels?.media?.senders;
      if (!senders) continue;
      if (videoTrack && senders.camera) {
        senders.camera.replaceTrack(videoTrack).catch(() => {});
        replaced = true;
      }
      if (audioTrack && senders.audio) {
        senders.audio.replaceTrack(audioTrack).catch(() => {});
        replaced = true;
      }
    }
    this.play.meshReplaced = replaced;
    if (replaced) this.onChange(null, 'camera');
    return replaced;
  }

  stopPlayMedia() {
    if (!this.play.active) return;
    const { savedCameraTrack, savedAudioTrack } = this.play;
    this.play = {
      active: false,
      videoTrack: null,
      audioTrack: null,
      savedCameraTrack: null,
      savedAudioTrack: null,
      meshReplaced: false
    };
    if (this.sfuMode) {
      this.#closeSlotProducer('playAudio');
      if (savedCameraTrack) this.#produceSlot('camera', savedCameraTrack).catch(() => {});
      else this.#closeSlotProducer('camera');
    }
    for (const peer of this.peers.values()) {
      const senders = peer.channels?.media?.senders;
      if (!senders) continue;
      if (senders.camera && savedCameraTrack) senders.camera.replaceTrack(savedCameraTrack).catch(() => {});
      if (senders.audio && savedAudioTrack) senders.audio.replaceTrack(savedAudioTrack).catch(() => {});
    }
    this.onChange(null, 'camera');
  }

  /* ---------------- Mic voice processing (MicFx) ---------------- */

  getMicSettings() {
    return { ...this.micSettings };
  }

  getMicLevel() {
    const fxLevel = this.micFx?.getLevel() ?? { rms: 0, db: -60, gateOpen: true };
    if (!this.micEnhancer) return fxLevel;
    try {
      // The enhancer's meter is tapped after suppression, so it reflects what
      // peers actually hear (and owns the final gate state).
      const stats = this.micEnhancer.getStats();
      const rms = Math.max(0, Number(stats.level) || 0);
      const db = rms > 0.0001 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
      return { rms, db, gateOpen: !stats.gated };
    } catch {
      return fxLevel;
    }
  }

  async listMicDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((d) => d.kind === 'audioinput');
    } catch {
      return [];
    }
  }

  /**
   * Update mic settings. Live WebAudio params apply instantly via
   * replaceTrack-free param changes; native (getUserMedia) params need a
   * fresh capture, swapped in place without renegotiation.
   */
  async setMicSettings(partial = {}) {
    const nativeChanged = NATIVE_MIC_KEYS.some(
      (key) => key in partial && partial[key] !== this.micSettings[key]
    );
    const enabledChanged =
      'enabled' in partial && partial.enabled !== this.micSettings.enabled;
    const enhanceChanged =
      'enhance' in partial && partial.enhance !== this.micSettings.enhance;
    this.micSettings = { ...this.micSettings, ...partial };
    saveMicSettings(this.micSettings);
    if (nativeChanged && this.tracks.audio && !this._switchingMic) {
      await this.#refreshAudioTrack();
    } else if ((enabledChanged || enhanceChanged) && this.tracks.audio && this.rawAudioTrack) {
      // Rebuild (or bypass) the WebAudio chain on the same raw capture.
      await this.#attachAudioTrack(this.rawAudioTrack);
    } else {
      this.micFx?.update(this.micSettings);
      this.#syncEnhancer();
    }
    return this.getMicSettings();
  }

  #syncEnhancer() {
    const enhancer = this.micEnhancer;
    if (!enhancer) return;
    try {
      enhancer.setStrength(this.micSettings.enhanceStrength ?? 0.85);
      enhancer.setGate(this.micSettings.gate !== false);
      enhancer.setGateThresholdDb(this.micSettings.gateThresholdDb ?? -42);
    } catch { /* keep the previous live values */ }
  }

  async #attachAudioTrack(rawTrack) {
    const previousFx = this.micFx;
    const previousEnhancer = this.micEnhancer;
    const previousRaw = this.rawAudioTrack;
    // Clear before rebuilding: if the new enhancer is skipped or fails, the
    // old one must not stay referenced (its stream is about to leave the
    // chain) — it is disposed with the previous pipeline below.
    this.micEnhancer = null;
    // One AudioContext for remote playback, MicFx and the enhancer: three
    // contexts cost ~3x CPU and add three resume/latency paths.
    const sharedCtx = this.#ensureAudioContext();
    const fx = new MicFx(this.micSettings, sharedCtx ? { audioContext: sharedCtx } : {});
    const fxTrack = await fx.process(rawTrack);
    // mic_ev2 second stage: STFT spectral suppression on top of MicFx.
    // Fail-safe — any failure returns the MicFx track (never breaks a call).
    let processed = fxTrack;
    if (this.micSettings.enhance !== false && fxTrack && fxTrack !== rawTrack && window.AudioContext) {
      try {
        const enhancer = createMicEnhancer({
          strength: this.micSettings.enhanceStrength ?? 0.85,
          gate: this.micSettings.gate !== false,
          gateThresholdDb: this.micSettings.gateThresholdDb ?? -42,
          ...(sharedCtx ? { audioContext: sharedCtx } : {})
        });
        const result = await enhancer.attach(new MediaStream([fxTrack]));
        if (result?.enhanced && result.stream) {
          const enhancedTrack = result.stream.getAudioTracks?.()[0];
          if (enhancedTrack) {
            processed = enhancedTrack;
            this.micEnhancer = enhancer;
          } else {
            enhancer.dispose();
          }
        } else {
          enhancer.dispose();
        }
      } catch { /* keep fxTrack */ }
    }
    this.micFx = fx;
    this.rawAudioTrack = rawTrack;
    this.processedAudioTrack = processed;
    rawTrack.addEventListener(
      'ended',
      () => {
        if (this.rawAudioTrack !== rawTrack) return; // already swapped
        this.#stopAudioPipeline();
        this.#setTrack('audio', null);
        this.onChange(null, 'audio');
        this.onError(this.translate('media.micDisconnected'));
      },
      { once: true }
    );
    // Swap the sent track, then retire the previous pipeline.
    this.#setTrack('audio', processed);
    if (previousFx && previousFx !== fx) previousFx.teardown(false);
    if (previousEnhancer && previousEnhancer !== this.micEnhancer) { try { previousEnhancer.dispose(); } catch { /* ignore */ } }
    if (previousRaw && previousRaw !== rawTrack) {
      try { previousRaw.stop(); } catch { /* ignore */ }
    }
    return processed;
  }

  async #refreshAudioTrack() {
    if (this._switchingMic) return;
    this._switchingMic = true;
    const previousRaw = this.rawAudioTrack;
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: audioConstraintsFrom(this.micSettings)
        });
      } catch (error) {
        // Unplugged / permission-changed device: retry with the default
        // input instead of failing the whole call.
        if (error?.name === 'OverconstrainedError' && this.micSettings.deviceId) {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: audioConstraintsFrom({ ...this.micSettings, deviceId: '' })
          });
        } else throw error;
      }
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error('no-audio-track');
      await this.#attachAudioTrack(track);
      if (previousRaw && previousRaw !== track) {
        try { previousRaw.stop(); } catch { /* ignore */ }
      }
      this.onChange(null, 'audio');
    } catch (error) {
      this.onError(this.translate(friendlyMediaError(error)));
    } finally {
      this._switchingMic = false;
    }
  }

  #stopAudioPipeline() {
    if (this.micEnhancer) {
      try { this.micEnhancer.dispose(); } catch { /* ignore */ }
      this.micEnhancer = null;
    }
    if (this.micFx) {
      this.micFx.teardown(false);
      this.micFx = null;
    }
    if (this.rawAudioTrack && this.rawAudioTrack !== this.processedAudioTrack) {
      try { this.rawAudioTrack.stop(); } catch { /* ignore */ }
    }
    this.rawAudioTrack = null;
    this.processedAudioTrack = null;
  }

  /* ---------------- Streams ---------------- */

  getLocalStream(kind) {
    return this.localStreams[kind] ?? null;
  }

  getRemoteStream(peerId, kind) {
    // SFU consumers land in per-peer streams; prefer them when present so
    // tiles/stage (which ask for 'camera'/'screen'/'audio') work unchanged.
    const sfuStream = this.sfuStreams.get(peerId)?.[kind];
    if (sfuStream && sfuStream.getTracks().length) return sfuStream;
    const peer = this.peers.get(peerId);
    if (!peer) return null;
    const channelName = kind === 'screen' ? 'screen' : 'media';
    const channel = peer.channels[channelName];
    return channel?.streams?.[kind] ?? null;
  }

  isOn(kind) {
    if (kind === 'play') return this.play.active;
    return Boolean(this.tracks[kind]);
  }

  hasPeer(id) {
    return this.peers.has(id);
  }

  /* ---------------- Peer lifecycle ---------------- */

  async connectToPeer(id) {
    if (!id) return;
    const peer = this.#ensurePeer(id);
    // SFU first: when the server accepts the join we never open mesh peer
    // connections at all. Failure (old server, no voice scope yet, SFU
    // down) falls through to the proven mesh negotiation below.
    if (!this.sfuMode) {
      const ok = await this.joinSfu().catch(() => false);
      if (ok) return;
    }
    await Promise.allSettled(
      ['media', 'screen'].map((name) => this.#negotiate(peer, name))
    );
  }

  closePeer(id) {
    for (const [producerId, entry] of [...this.sfuConsumers]) {
      if (entry.peerId === id) this.#removeSfuConsumer(producerId);
    }
    this.sfuStreams.delete(id);
    const peer = this.peers.get(id);
    if (!peer) return;
    for (const channel of Object.values(peer.channels)) {
      if (!channel) continue;
      channel.pc.onicecandidate = null;
      channel.pc.ontrack = null;
      channel.pc.onconnectionstatechange = null;
      try {
        channel.pc.close();
      } catch {
        // already closed
      }
    }
    this.#stopMonitor(`remote:${id}`);
    this.#teardownPeerAudio(id);
    if (peer.audioEl) {
      peer.audioEl.pause?.();
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
    }
    this.peers.delete(id);
  }

  closeAll() {
    for (const id of [...this.peers.keys()]) this.closePeer(id);
  }

  dispose() {
    try { this.socket?.emit?.('sfu:leave', {}); } catch { /* ignore */ }
    this.stopPlayMedia();
    this.closeAll();
    this.#closeSfuClient();
    this.#stopAudioPipeline();
    for (const kind of Object.keys(this.tracks)) {
      if (this.tracks[kind]) {
        try {
          this.tracks[kind].stop();
        } catch {
          // ignore
        }
        this.tracks[kind] = null;
      }
    }
    this.#stopMonitor('local');
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }

  /* ---------------- Signaling ---------------- */

  #bindSignaling() {
    this.socket.on('webrtc:offer', (payload) => this.#handleOffer(payload));
    this.socket.on('webrtc:answer', (payload) => this.#handleAnswer(payload));
    this.socket.on('webrtc:ice', (payload) => this.#handleIce(payload));
  }

  async #handleOffer({ from, channel: channelName, sdp }) {
    if (!from || !CHANNEL_KINDS[channelName] || !sdp) return;
    const peer = this.#ensurePeer(from);
    let channel = peer.channels[channelName];

    try {
      if (!channel) {
        channel = await this.#createChannel(peer, channelName, { withTransceivers: false });
      }
      if (channel.pc.signalingState !== 'stable') {
        // A simultaneous offer would be unusual; the joiner is always the
        // initiator, so we simply ignore the duplicate.
        return;
      }
      await channel.pc.setRemoteDescription(sdp);
      this.#configureIncomingTransceivers(peer, channel);
      await this.#flushCandidates(channel);
      const answer = await channel.pc.createAnswer();
      await channel.pc.setLocalDescription(answer);
      this.socket.emit('webrtc:answer', {
        to: from,
        channel: channelName,
        sdp: channel.pc.localDescription
      });
    } catch (error) {
      console.error('WebRTC offer failed', error);
      this.onError(this.translate('media.peerOfferFailed'));
    }
  }

  async #handleAnswer({ from, channel: channelName, sdp }) {
    if (!from || !CHANNEL_KINDS[channelName] || !sdp) return;
    const peer = this.peers.get(from);
    const channel = peer?.channels?.[channelName];
    if (!channel) return;

    try {
      await channel.pc.setRemoteDescription(sdp);
      this.#bindReceivers(peer, channel);
      await this.#flushCandidates(channel);
    } catch (error) {
      console.error('WebRTC answer failed', error);
      this.onError(this.translate('media.peerAnswerFailed'));
    }
  }

  async #handleIce({ from, channel: channelName, candidate }) {
    if (!from || !candidate || !CHANNEL_KINDS[channelName]) return;
    const peer = this.peers.get(from);
    if (!peer) return;
    const channel = peer.channels[channelName];
    if (!channel) {
      // Cap the pre-channel queue (DoS: flood ICE before offer).
      if (peer.iceQueue[channelName].length < 100) peer.iceQueue[channelName].push(candidate);
      return;
    }
    if (!channel.pc.remoteDescription) {
      if (channel.pendingCandidates.length < 100) channel.pendingCandidates.push(candidate);
      return;
    }
    try {
      // Rebuild a real RTCIceCandidate when available; a plain dict also
      // works in most browsers, but the constructor is the portable form.
      const init =
        typeof RTCIceCandidate === 'function'
          ? (() => { try { return new RTCIceCandidate(candidate); } catch { return candidate; } })()
          : candidate;
      await channel.pc.addIceCandidate(init);
    } catch {
      // Candidates arriving after close are harmless.
    }
  }

  async #negotiate(peer, channelName) {
    const channel =
      peer.channels[channelName] ??
      await this.#createChannel(peer, channelName, { withTransceivers: true });
    if (channel.pc.signalingState !== 'stable') return;

    try {
      const offer = await channel.pc.createOffer();
      await channel.pc.setLocalDescription(offer);
      this.socket.emit('webrtc:offer', {
        to: peer.id,
        channel: channelName,
        sdp: channel.pc.localDescription
      });
    } catch (error) {
      console.error('WebRTC negotiation failed', error);
    }
  }

  #ensurePeer(id) {
    let peer = this.peers.get(id);
    if (peer) return peer;

    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.muted = false;
    audioEl.dataset.peer = id;
    audioEl.dataset.peerVolume = String(this.getPeerVolume(id));
    audioEl.volume = Math.min(1, this._effectiveVolume(id));
    this.audioContainer.append(audioEl);

    peer = {
      id,
      channels: { media: null, screen: null },
      iceQueue: { media: [], screen: [] },
      audioEl
    };
    this.peers.set(id, peer);
    return peer;
  }

  async #createChannel(peer, name, { withTransceivers }) {
    const existing = peer.channels[name];
    if (existing) return existing;
    const iceServers = await getIceServers();
    // A concurrent offer/negotiation may have created it while we waited.
    if (peer.channels[name]) return peer.channels[name];
    const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    const channel = {
      name,
      pc,
      kinds: {},
      senders: {},
      streams: {
        audio: new MediaStream(),
        camera: new MediaStream(),
        screen: new MediaStream()
      },
      pendingCandidates: [...peer.iceQueue[name]].slice(0, 100),
      hasRemoteDescription: false
    };
    peer.iceQueue[name] = [];
    peer.channels[name] = channel;

    if (withTransceivers) {
      for (const kind of CHANNEL_KINDS[name]) {
        const transceiver = pc.addTransceiver(kind === 'audio' ? 'audio' : 'video', {
          direction: 'sendrecv'
        });
        this.#registerTransceiver(peer, channel, kind, transceiver);
        if (this.tracks[kind]) {
          transceiver.sender.replaceTrack(this.tracks[kind]).catch(() => {});
        }
      }
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      // A raw RTCIceCandidate does not always survive Socket.IO's JSON
      // encoding — send a plain object explicitly.
      const candidate =
        typeof event.candidate.toJSON === 'function'
          ? event.candidate.toJSON()
          : event.candidate;
      this.socket.emit('webrtc:ice', {
        to: peer.id,
        channel: name,
        candidate
      });
    };

    pc.ontrack = (event) => {
      const kind = this.#kindFor(channel, event.transceiver);
      if (!kind) return;
      const stream = channel.streams[kind];
      if (!stream.getTracks().includes(event.track)) stream.addTrack(event.track);
      this.#watchMuted(event.track, () => this.onChange(peer.id, kind));
      if (kind === 'audio') this.#attachRemoteAudio(peer, channel);
      this.onChange(peer.id, kind);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected' && name === 'media') {
        // (Re)bind the audio element once the transport is up — ontrack
        // may have fired before the element was ready to play.
        this.#attachRemoteAudio(peer, channel);
      }
      // Only 'failed' is fatal. 'disconnected' is usually transient
      // (ICE consent loss / Wi-Fi blip) and recovers on its own —
      // closing on it used to kill working calls and could resurrect
      // peers who had already left the room.
      if (pc.connectionState === 'failed') {
        const peerId = peer.id;
        this.closePeer(peerId);
        this.onError(this.translate('media.peerFailed'));
        setTimeout(() => {
          if (!this.socket?.connected) return;
          this.connectToPeer(peerId).catch(() => {});
        }, 1500);
      }
    };

    return channel;
  }

  #configureIncomingTransceivers(peer, channel) {
    const transceivers = channel.pc.getTransceivers();
    const kinds = CHANNEL_KINDS[channel.name];
    channel.hasRemoteDescription = true;

    transceivers.forEach((transceiver, index) => {
      const kind = kinds[index];
      if (!kind) return;
      try {
        transceiver.direction = 'sendrecv';
      } catch {
        // Some browsers may lock direction at this point; the answer will
        // still work as recvonly, only the late local track is affected.
      }
      this.#registerTransceiver(peer, channel, kind, transceiver);
      if (this.tracks[kind]) {
        transceiver.sender.replaceTrack(this.tracks[kind]).catch(() => {});
      }
    });

    this.#attachRemoteAudio(peer, channel);
  }

  #registerTransceiver(peer, channel, kind, transceiver) {
    channel.kinds[kind] = transceiver;
    channel.senders[kind] = transceiver.sender;
    const stream = channel.streams[kind];
    const track = transceiver.receiver.track;
    if (track && !stream.getTracks().includes(track)) {
      stream.addTrack(track);
      // Placeholder receiver tracks start muted — flip the tile when the
      // first real frame lands (unmute) and back when it stalls (mute).
      this.#watchMuted(track, () => this.onChange(peer.id, kind));
    }
    if (kind === 'audio') this.#attachRemoteAudio(peer, channel);
  }

  #watchMuted(track, notify) {
    if (!track || typeof track.addEventListener !== 'function') return;
    for (const type of ['mute', 'unmute', 'ended']) {
      try { track.addEventListener(type, notify, { passive: true }); } catch { /* ignore */ }
    }
  }

  #bindReceivers(peer, channel) {
    channel.hasRemoteDescription = true;
    for (const kind of CHANNEL_KINDS[channel.name]) {
      const transceiver = channel.kinds[kind];
      const track = transceiver?.receiver?.track;
      if (track && !channel.streams[kind].getTracks().includes(track)) {
        channel.streams[kind].addTrack(track);
      }
    }
    this.#attachRemoteAudio(peer, channel);
  }

  async #flushCandidates(channel) {
    const pending = channel.pendingCandidates.splice(0);
    for (const candidate of pending) {
      try {
        const init =
          typeof RTCIceCandidate === 'function'
            ? (() => { try { return new RTCIceCandidate(candidate); } catch { return candidate; } })()
            : candidate;
        await channel.pc.addIceCandidate(init);
      } catch {
        // Ignore stale candidates.
      }
    }
  }

  #kindFor(channel, transceiver) {
    for (const [kind, candidate] of Object.entries(channel.kinds)) {
      if (candidate === transceiver) return kind;
    }
    const index = channel.pc.getTransceivers().indexOf(transceiver);
    return CHANNEL_KINDS[channel.name][index] ?? null;
  }

  #attachRemoteAudio(peer, channel) {
    // Only the media channel carries audio. The screen channel has an
    // (empty) audio stream placeholder — assigning it would overwrite the
    // real media stream and silence the peer.
    if (channel.name !== 'media') return;
    const stream = channel.streams.audio;
    if (!stream?.getAudioTracks?.().length) return;

    // WebAudio path: stream -> GainNode -> destination. This allows
    // per-peer boost above 100% (up to 200%). Only route when the context
    // is actually RUNNING — a suspended context (autoplay policy: created
    // outside a user gesture) outputs silence while the element stays
    // muted, which made nobody hear anybody in rooms AND servers.
    // Otherwise fall back to the plain <audio> element (clamped to 1.0).
    const context = this.#ensureAudioContext();
    let routed = false;
    if (context && context.state === 'running') {
      try {
        context.resume?.().catch(() => {});
        if (!this.peerAudio.has(peer.id)) {
          const source = context.createMediaStreamSource(stream);
          const gain = context.createGain();
          gain.gain.value = this._effectiveVolume(peer.id);
          source.connect(gain);
          gain.connect(context.destination);
          this.peerAudio.set(peer.id, { source, gain });
        } else {
          // Stream may have been replaced (track re-negotiated): rebuild.
          const existing = this.peerAudio.get(peer.id);
          if (existing.source.stream !== stream) {
            this.#teardownPeerAudio(peer.id);
            const source = context.createMediaStreamSource(stream);
            const gain = context.createGain();
            gain.gain.value = this._effectiveVolume(peer.id);
            source.connect(gain);
            gain.connect(context.destination);
            this.peerAudio.set(peer.id, { source, gain });
          }
        }
        routed = true;
      } catch { /* fall through to element playback */ }
    }

    if (peer.audioEl.srcObject !== stream) {
      peer.audioEl.srcObject = stream;
    }
    const effective = this._effectiveVolume(peer.id);
    peer.audioEl.dataset.gainRouted = routed ? '1' : '';
    peer.audioEl.dataset.peerVolume = String(this.getPeerVolume(peer.id));
    if (routed) {
      // Avoid double playback: WebAudio handles the sound.
      peer.audioEl.muted = true;
    } else {
      peer.audioEl.muted = effective === 0;
      peer.audioEl.volume = Math.min(1, effective);
      peer.audioEl.play?.().catch(() => {});
    }
    this.#monitor(`remote:${peer.id}`, stream);
  }

  /* ---------------- Local tracks ---------------- */

  async #adoptStream(stream) {
    for (const track of stream.getTracks()) {
      if (track.kind === 'audio') {
        // Raw mic -> MicFx -> processed track actually sent to peers.
        await this.#attachAudioTrack(track);
      } else if (track.kind === 'video') {
        this.#watchTrack(track, 'camera');
        this.#setTrack('camera', track);
      }
    }
  }

  #setTrack(kind, track) {
    const previous = this.tracks[kind] ?? null;
    if (previous === track) return;

    this.tracks[kind] = track;
    const localStream = this.localStreams[kind];
    for (const existing of localStream.getTracks()) localStream.removeTrack(existing);
    if (track) localStream.addTrack(track);

    for (const peer of this.peers.values()) {
      for (const channel of Object.values(peer.channels)) {
        const sender = channel?.senders?.[kind];
        if (!sender) continue;
        sender.replaceTrack(track).catch(() => {});
      }
    }

    // SFU: mirror the same swap on the producer. getUserMedia may run
    // before the SFU join finished, so kick a lazy join here too — when it
    // lands, #joinSfuInner produces every live track.
    if (['audio', 'camera', 'screen'].includes(kind)) {
      if (this.play.active && (kind === 'camera' || kind === 'audio')) {
        // A /play file currently owns the camera/playAudio slots; a fresh
        // webcam/mic swap waits until playback stops and restores it.
      } else if (this.sfuMode) {
        if (track) this.#produceSlot(kind, track).catch(() => {});
        else this.#closeSlotProducer(kind);
      } else if (track && this.socket?.connected) {
        this.joinSfu().catch(() => {});
      }
    }

    if (previous) {
      try {
        previous.stop();
      } catch {
        // already stopped
      }
    }

    if (kind === 'audio') {
      this.#stopMonitor('local');
      if (track) this.#monitor('local', localStream);
    }
    if (kind === 'camera' || kind === 'screen') this.onChange(null, kind);
  }

  #watchTrack(track, kind) {
    track.addEventListener(
      'ended',
      () => {
        if (this.tracks[kind] !== track) return;
        this.#setTrack(kind, null);
        this.onChange(null, kind);
        this.onError(
          this.translate(
            kind === 'screen'
              ? 'media.screenStopped'
              : kind === 'audio'
                ? 'media.micDisconnected'
                : 'media.cameraDisconnected'
          )
        );
      },
      { once: true }
    );
  }

  /* ---------------- Speaking detection ---------------- */

  #ensureAudioContext() {
    if (this.audioContext) return this.audioContext;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
      this.audioContext = new AudioCtx();
      return this.audioContext;
    } catch {
      return null;
    }
  }

  #monitor(key, stream) {
    if (!stream || !stream.getAudioTracks().length) return;
    // Don't rebuild the analyser on every attach — same stream = same monitor.
    if (this._monitorStreams.get(key) === stream && this.monitors.has(key)) return;
    this.#stopMonitor(key);
    this._monitorStreams.set(key, stream);

    const context = this.#ensureAudioContext();
    if (!context) return;

    context.resume().catch(() => {});

    let source;
    let analyser;
    try {
      source = context.createMediaStreamSource(stream);
      analyser = context.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.55;
      source.connect(analyser);
    } catch {
      return;
    }

    const data = new Uint8Array(analyser.fftSize);
    let speaking = false;
    let frame = 0;

    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) {
        const value = (data[i] - 128) / 128;
        sum += value * value;
      }
      const rms = Math.sqrt(sum / data.length);
      const isSpeaking = rms > 0.045;
      if (isSpeaking !== speaking) {
        speaking = isSpeaking;
        this.onSpeaking(key === 'local' ? 'self' : key.slice('remote:'.length), isSpeaking);
      }
      frame = requestAnimationFrame(tick);
    };

    frame = requestAnimationFrame(tick);

    this.monitors.set(key, () => {
      cancelAnimationFrame(frame);
      source.disconnect();
      analyser.disconnect();
    });
  }

  #stopMonitor(key) {
    this._monitorStreams.delete(key);
    const stop = this.monitors.get(key);
    if (!stop) return;
    stop();
    this.monitors.delete(key);
  }
}
