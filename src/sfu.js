/**
 * Integrated mediasoup SFU (v15.3).
 *
 * One mediasoup Router per voice scope (a standalone room, a permanent
 * server voice channel, or an ephemeral temp voice room). Every publisher
 * sends each track ONCE to the server; the SFU fans it out to every other
 * participant with one consumer each. That replaces the old full mesh,
 * where 6-7 people meant 30+ peer connections and every uplink carried
 * N-1 copies of the same stream — the mesh collapsed long before the
 * network did.
 *
 * The worker pool is created lazily on the first `sfu:join`, so a server
 * that never uses voice never spawns a mediasoup worker process, and a
 * broken/missing mediasoup binary degrades to the old WebRTC mesh on the
 * client instead of taking chat down.
 *
 * Configuration (env):
 * - HUSH_SFU=off            disable the SFU entirely (mesh fallback only)
 * - HUSH_SFU_WORKERS=<n>    mediasoup workers (default: CPU count, cap 8)
 * - HUSH_SFU_ANNOUNCED_IP   public IP clients must reach for UDP media
 *                           (required when Hush sits behind NAT; also
 *                           accepts the classic MEDIASOUP_ANNOUNCED_IP)
 */

import os from 'node:os';
import * as mediasoup from 'mediasoup';

export const SFU_SLOTS = Object.freeze(['audio', 'camera', 'screen', 'playAudio', 'play']);
export const SFU_MAX_PEERS_PER_ROOM = 50;
// One peer legitimately publishes at most one track per slot+kind (mic,
// camera, screen video/audio, playback) — 8 leaves headroom for screen
// audio+video and playback swaps while stopping producer spam.
export const SFU_MAX_PRODUCERS_PER_PEER = 8;

const ROUTER_CODECS = [
  {
    kind: 'audio',
    mimeType: 'audio/opus',
    clockRate: 48000,
    channels: 2
  },
  {
    kind: 'video',
    mimeType: 'video/VP8',
    clockRate: 90000,
    parameters: { 'x-google-start-bitrate': 1000 }
  },
  {
    kind: 'video',
    mimeType: 'video/VP9',
    clockRate: 90000,
    parameters: { 'profile-id': 2, 'x-google-start-bitrate': 1000 }
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '4d0032',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 1000
    }
  },
  {
    kind: 'video',
    mimeType: 'video/H264',
    clockRate: 90000,
    parameters: {
      'packetization-mode': 1,
      'profile-level-id': '42e01f',
      'level-asymmetry-allowed': 1,
      'x-google-start-bitrate': 1000
    }
  }
];

export function sfuEnabledFromEnv(env = process.env) {
  // mediasoup needs long-lived worker processes and inbound UDP on a public
  // IP — none of which exist on Vercel. Auto-disable there so voice degrades
  // to the WebRTC mesh instead of failing every sfu:join.
  if (env.VERCEL && String(env.VERCEL) !== '0') return false;
  return String(env.HUSH_SFU || '').toLowerCase() !== 'off'
    && String(env.HUSH_SFU_ENABLED || '1') !== '0';
}

export function sfuWorkerCountFromEnv(env = process.env) {
  const parsed = Number.parseInt(String(env.HUSH_SFU_WORKERS || ''), 10);
  if (Number.isFinite(parsed) && parsed > 0) return Math.min(16, parsed);
  return Math.min(8, Math.max(1, os.cpus().length || 1));
}

export function sfuAnnouncedIpFromEnv(env = process.env) {
  return String(env.HUSH_SFU_ANNOUNCED_IP || env.MEDIASOUP_ANNOUNCED_IP || '').trim();
}

/** Only known slots may reach a producer's appData (never trust the client). */
export function cleanProducerAppData(raw = {}) {
  const slot = SFU_SLOTS.includes(raw?.slot) ? raw.slot : null;
  if (!slot) return null;
  return { slot };
}

function transportOptions(announcedIp) {
  const listenIps = announcedIp
    ? [{ ip: '0.0.0.0', announcedIp }]
    : [{ ip: '0.0.0.0' }];
  return {
    listenIps,
    enableUdp: true,
    enableTcp: true,
    preferUdp: true,
    initialAvailableOutgoingBitrate: 1_000_000,
    minimumAvailableOutgoingBitrate: 300_000,
    maxIncomingBitrate: 3_000_000
  };
}

export class SfuManager {
  /**
   * @param {object} [options]
   * @param {Console|object} [options.log]
   * @param {boolean} [options.enabled]
   * @param {number} [options.numWorkers]
   * @param {string} [options.announcedIp]
   * @param {function} [options.onProducerClosed] (scopeId, peerId, producerId) => void
   * @param {function} [options.onProducerCreated] (scopeId, peerId, producer) => void
   * @param {number} [options.maxProducersPerPeer]
   */
  constructor({
    log = console,
    enabled = sfuEnabledFromEnv(),
    numWorkers = sfuWorkerCountFromEnv(),
    announcedIp = sfuAnnouncedIpFromEnv(),
    onProducerClosed = null,
    onProducerCreated = null,
    maxProducersPerPeer = SFU_MAX_PRODUCERS_PER_PEER
  } = {}) {
    this.log = log;
    this.enabled = enabled !== false;
    this.numWorkers = numWorkers;
    this.announcedIp = announcedIp || '';
    this.onProducerClosed = onProducerClosed;
    this.onProducerCreated = onProducerCreated;
    const cap = Math.trunc(Number(maxProducersPerPeer));
    this.maxProducersPerPeer = Number.isFinite(cap) && cap > 0 ? cap : SFU_MAX_PRODUCERS_PER_PEER;

    this.workers = [];
    this.rooms = new Map(); // scopeId -> { id, router, peers: Map<peerId, session> }
    this.initialised = false;
    this.initing = null;
    this.nextWorker = 0;
    this.closed = false;
  }

  stats() {
    let peers = 0;
    let producers = 0;
    let consumers = 0;
    for (const room of this.rooms.values()) {
      peers += room.peers.size;
      for (const session of room.peers.values()) {
        producers += session.producers.size;
        consumers += session.consumers.size;
      }
    }
    return {
      enabled: this.enabled,
      workers: this.workers.length,
      rooms: this.rooms.size,
      peers,
      producers,
      consumers,
      announcedIp: this.announcedIp || null
    };
  }

  async init() {
    if (this.initialised) return true;
    if (!this.enabled || this.closed) return false;
    if (this.initing) return this.initing;
    this.initing = (async () => {
      try {
        for (let index = 0; index < this.numWorkers; index += 1) {
          const worker = await mediasoup.createWorker({
            logLevel: 'warn',
            logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp', 'rtx', 'bwe', 'score', 'simulcast', 'svc']
          });
          worker.on('died', (error) => {
            try { this.log?.error?.('mediasoup worker died', error); } catch { /* ignore */ }
            this.workers = this.workers.filter((candidate) => candidate !== worker);
            for (const [scopeId, room] of [...this.rooms]) {
              if (room.router.worker === worker) this.rooms.delete(scopeId);
            }
          });
          this.workers.push(worker);
        }
        this.initialised = this.workers.length > 0;
        return this.initialised;
      } catch (error) {
        try { this.log?.error?.('mediasoup init failed, SFU disabled for this process', error); } catch { /* ignore */ }
        this.initialised = false;
        return false;
      } finally {
        this.initing = null;
      }
    })();
    return this.initing;
  }

  pickWorker() {
    if (!this.workers.length) return null;
    const worker = this.workers[this.nextWorker % this.workers.length];
    this.nextWorker += 1;
    return worker;
  }

  async getRoom(scopeId) {
    if (!(await this.init())) return null;
    let room = this.rooms.get(scopeId);
    if (room && !room.router.closed) return room;
    const worker = this.pickWorker();
    if (!worker) return null;
    const router = await worker.createRouter({ mediaCodecs: ROUTER_CODECS });
    room = { id: scopeId, router, peers: new Map() };
    this.rooms.set(scopeId, room);
    return room;
  }

  /** Locate a peer session in any scope (used on socket disconnect). */
  findPeer(peerId) {
    for (const room of this.rooms.values()) {
      const session = room.peers.get(peerId);
      if (session) return { room, session };
    }
    return null;
  }

  getPeer(scopeId, peerId) {
    return this.rooms.get(scopeId)?.peers.get(peerId) ?? null;
  }

  listProducers(scopeId, exceptPeerId = null) {
    const room = this.rooms.get(scopeId);
    if (!room) return [];
    const out = [];
    for (const [peerId, session] of room.peers) {
      if (peerId === exceptPeerId) continue;
      for (const producer of session.producers.values()) {
        if (producer.closed) continue;
        out.push({
          peerId,
          producerId: producer.id,
          kind: producer.kind,
          appData: { ...(producer.appData || {}) }
        });
      }
    }
    return out;
  }

  /**
   * Join (or re-join) a voice scope. A peer only ever lives in ONE scope:
   * joining a second scope removes it from the first (voice channel switch).
   */
  async join(scopeId, peerId) {
    if (!this.enabled) return { ok: false, error: 'sfu-disabled' };
    if (!scopeId || !peerId) return { ok: false, error: 'sfu-invalid-scope' };
    const previous = this.findPeer(peerId);
    if (previous && previous.room.id !== scopeId) this.removePeer(previous.room.id, peerId);
    const room = await this.getRoom(scopeId);
    if (!room) return { ok: false, error: 'sfu-unavailable' };
    if (!room.peers.has(peerId) && room.peers.size >= SFU_MAX_PEERS_PER_ROOM) {
      return { ok: false, error: 'sfu-room-full' };
    }
    if (!room.peers.has(peerId)) {
      room.peers.set(peerId, {
        id: peerId,
        scopeId,
        sendTransport: null,
        recvTransport: null,
        producers: new Map(),
        consumers: new Map(), // consumerId -> consumer
        consumerByProducer: new Map(), // producerId -> consumer
        createdAt: Date.now()
      });
    }
    return {
      ok: true,
      rtpCapabilities: room.router.rtpCapabilities,
      peers: this.listProducers(scopeId, peerId)
    };
  }

  async createTransport(scopeId, peerId, direction) {
    const session = this.getPeer(scopeId, peerId);
    if (!session) throw new Error('sfu-not-joined');
    const room = this.rooms.get(scopeId);
    const key = direction === 'send' ? 'sendTransport' : 'recvTransport';
    if (session[key] && !session[key].closed) {
      const existing = session[key];
      return this.transportParams(existing, direction === 'send');
    }
    const transport = await room.router.createWebRtcTransport(transportOptions(this.announcedIp));
    session[key] = transport;
    transport.on('dtlsstatechange', (state) => {
      if (state === 'closed') {
        try { transport.close(); } catch { /* ignore */ }
      }
    });
    transport.on('@close', () => {
      if (direction === 'send') {
        for (const producer of [...session.producers.values()]) {
          try { producer.close(); } catch { /* ignore */ }
        }
        session.producers.clear();
      } else {
        for (const consumer of [...session.consumers.values()]) {
          try { consumer.close(); } catch { /* ignore */ }
        }
        session.consumers.clear();
        session.consumerByProducer.clear();
      }
    });
    return this.transportParams(transport, direction === 'send');
  }

  transportParams(transport, sending) {
    return {
      id: transport.id,
      iceParameters: transport.iceParameters,
      iceCandidates: transport.iceCandidates,
      dtlsParameters: transport.dtlsParameters,
      sctpParameters: transport.sctpParameters,
      // mediasoup-client expects `iceServers` only for its own STUN/TURN
      // gathering; our transports gather host candidates via listenIps.
      iceServers: []
    };
  }

  async connectTransport(scopeId, peerId, { direction, dtlsParameters } = {}) {
    const session = this.getPeer(scopeId, peerId);
    if (!session) throw new Error('sfu-not-joined');
    const transport = direction === 'send' ? session.sendTransport : session.recvTransport;
    if (!transport || transport.closed) throw new Error('sfu-no-transport');
    await transport.connect({ dtlsParameters });
    return { ok: true };
  }

  async produce(scopeId, peerId, { kind, rtpParameters, appData } = {}) {
    const session = this.getPeer(scopeId, peerId);
    if (!session?.sendTransport || session.sendTransport.closed) throw new Error('sfu-no-transport');
    const cleanAppData = cleanProducerAppData(appData);
    if (!cleanAppData) throw new Error('sfu-invalid-slot');
    if (kind !== 'audio' && kind !== 'video') throw new Error('sfu-invalid-kind');
    for (const [existingId, existing] of [...session.producers]) {
      if (existing.closed) session.producers.delete(existingId);
    }
    const activeProducers = [...session.producers.values()];
    if (activeProducers.length >= this.maxProducersPerPeer) throw new Error('sfu-producer-limit');
    if (activeProducers.some((existing) => existing.kind === kind && existing.appData?.slot === cleanAppData.slot)) {
      throw new Error('sfu-duplicate-producer');
    }
    const producer = await session.sendTransport.produce({ kind, rtpParameters, appData: cleanAppData });
    session.producers.set(producer.id, producer);
    producer.on('transportclose', () => {
      session.producers.delete(producer.id);
    });
    producer.observer.on('close', () => {
      session.producers.delete(producer.id);
      try { this.onProducerClosed?.(scopeId, peerId, producer.id); } catch { /* ignore */ }
    });
    try { this.onProducerCreated?.(scopeId, peerId, producer); } catch { /* ignore */ }
    return producer;
  }

  closeProducer(scopeId, peerId, producerId) {
    const session = this.getPeer(scopeId, peerId);
    const producer = session?.producers.get(producerId);
    if (producer) {
      try { producer.close(); } catch { /* ignore */ }
      session.producers.delete(producerId);
      return true;
    }
    return false;
  }

  findProducer(scopeId, producerId) {
    const room = this.rooms.get(scopeId);
    if (!room) return null;
    for (const [peerId, session] of room.peers) {
      const producer = session.producers.get(producerId);
      if (producer && !producer.closed) return { peerId, producer };
    }
    return null;
  }

  async consume(scopeId, peerId, { producerId, rtpCapabilities } = {}) {
    const session = this.getPeer(scopeId, peerId);
    if (!session?.recvTransport || session.recvTransport.closed) throw new Error('sfu-no-transport');
    const found = this.findProducer(scopeId, producerId);
    if (!found) throw new Error('sfu-producer-not-found');
    const { producer } = found;
    if (!this.rooms.get(scopeId).router.canConsume({ producerId: producer.id, rtpCapabilities })) {
      throw new Error('sfu-cannot-consume');
    }
    const existing = session.consumerByProducer.get(producer.id);
    if (existing && !existing.closed) {
      return { consumer: existing, params: this.consumerParams(existing), producer };
    }
    const consumer = await session.recvTransport.consume({
      producerId: producer.id,
      rtpCapabilities,
      paused: true
    });
    session.consumers.set(consumer.id, consumer);
    session.consumerByProducer.set(producer.id, consumer);
    consumer.on('transportclose', () => {
      session.consumers.delete(consumer.id);
      session.consumerByProducer.delete(producer.id);
    });
    producer.on('close', () => {
      session.consumerByProducer.delete(producer.id);
      session.consumers.delete(consumer.id);
    });
    return { consumer, params: this.consumerParams(consumer), producer };
  }

  consumerParams(consumer) {
    return {
      id: consumer.id,
      producerId: consumer.producerId,
      kind: consumer.kind,
      rtpParameters: consumer.rtpParameters,
      type: consumer.type,
      producerPaused: consumer.producerPaused
    };
  }

  async resumeConsumer(scopeId, peerId, consumerId) {
    const session = this.getPeer(scopeId, peerId);
    const consumer = session?.consumers.get(consumerId);
    if (!consumer || consumer.closed) throw new Error('sfu-consumer-not-found');
    await consumer.resume();
    return { ok: true };
  }

  removePeer(scopeId, peerId) {
    const room = this.rooms.get(scopeId);
    if (!room) return false;
    const session = room.peers.get(peerId);
    if (!session) return false;
    room.peers.delete(peerId);
    for (const producer of [...session.producers.values()]) {
      try { producer.close(); } catch { /* ignore */ }
    }
    session.producers.clear();
    for (const consumer of [...session.consumers.values()]) {
      try { consumer.close(); } catch { /* ignore */ }
    }
    session.consumers.clear();
    session.consumerByProducer.clear();
    for (const key of ['sendTransport', 'recvTransport']) {
      try { session[key]?.close(); } catch { /* ignore */ }
      session[key] = null;
    }
    if (!room.peers.size) {
      try { room.router.close(); } catch { /* ignore */ }
      this.rooms.delete(scopeId);
    }
    return true;
  }

  removePeerEverywhere(peerId) {
    const found = this.findPeer(peerId);
    if (!found) return false;
    return this.removePeer(found.room.id, peerId);
  }

  async close() {
    this.closed = true;
    for (const room of this.rooms.values()) {
      try { room.router.close(); } catch { /* ignore */ }
    }
    this.rooms.clear();
    for (const worker of this.workers) {
      try { worker.close(); } catch { /* ignore */ }
    }
    this.workers = [];
    this.initialised = false;
  }

  /** Test/ops helper: is a worker actually running? */
  get ready() {
    return this.initialised && this.workers.length > 0;
  }
}

export function createSfuManager(options = {}) {
  return new SfuManager(options);
}

export default createSfuManager;
