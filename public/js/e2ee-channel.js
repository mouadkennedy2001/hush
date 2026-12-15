// WebRTC Data Channel key hand-off for server E2EE (and rooms, v15.19).
//
// The socket server only relays SDP/ICE. The AES key itself travels over the
// encrypted DTLS Data Channel between two browsers, so the server never sees
// it. The public `kid` from the server summary is checked before accepting a
// key, which catches accidental/mismatched keys (not a malicious server that
// lies about the fingerprint — the invite-link key is the out-of-band anchor).
//
// Scope: `serverId` + the default `server:e2ee:*` events serve permanent
// servers (any key holder may offer). Standalone rooms pass `scopeId` =
// room code, room-scoped events, and an `onOfferRequest` approval gate so
// only the room host shares the key, and only after approving the request.

import { keyFingerprint } from './e2ee.js';
import { getIceServers } from './ice.js';

const CONNECT_TIMEOUT_MS = 12_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PEERS = 4;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export class E2eeKeyExchange {
  constructor({ socket, serverId, scopeId, events, expectedKid, getRawKey, onKey, onStatus, onOfferRequest }) {
    this.socket = socket;
    // Wire-protocol binding id: server id for servers, room code for rooms.
    this.serverId = scopeId || serverId;
    this.events = events || {
      need: 'server:e2ee:need',
      hello: 'server:e2ee:hello',
      signal: 'server:e2ee:signal'
    };
    // Optional explicit approval before offering the key (rooms: the host
    // approves each request). Receives ({from, fromName, kid}).
    this.onOfferRequest = typeof onOfferRequest === 'function' ? onOfferRequest : null;
    this.expectedKid = typeof expectedKid === 'function' ? expectedKid : () => expectedKid;
    this.getRawKey = typeof getRawKey === 'function' ? getRawKey : () => '';
    this.onKey = typeof onKey === 'function' ? onKey : () => {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.peers = new Map();
    this.pendingIce = new Map();
    this.destroyed = false;
    this.requestTimer = null;

    this.handleNeed = this.handleNeed.bind(this);
    this.handleHello = this.handleHello.bind(this);
    this.handleSignal = this.handleSignal.bind(this);
    socket.on(this.events.need, this.handleNeed);
    socket.on(this.events.hello, this.handleHello);
    socket.on(this.events.signal, this.handleSignal);
  }

  static available() {
    return typeof RTCPeerConnection === 'function';
  }

  /** Ask every online member for the group key. */
  requestKey() {
    if (this.destroyed) return false;
    if (!E2eeKeyExchange.available()) {
      this.onStatus('unsupported');
      return false;
    }
    this.onStatus('requesting');
    this.socket.emit(this.events.need, { kid: this.expectedKid() || '' });
    clearTimeout(this.requestTimer);
    this.requestTimer = setTimeout(() => {
      if (!this.destroyed && !this.getRawKey()) this.onStatus('unavailable');
    }, REQUEST_TIMEOUT_MS);
    return true;
  }

  async handleNeed({ from, fromName, kid } = {}) {
    if (this.destroyed || !from || from === this.socket.id) return;
    const rawKey = this.getRawKey();
    if (!rawKey) return;
    const expected = this.expectedKid() || '';
    // Do not offer a key to a peer that is waiting for a different one.
    if (kid && expected && kid !== expected) return;
    // Explicit approval gate (rooms): the holder decides per request.
    if (this.onOfferRequest) {
      let approved = false;
      try { approved = await this.onOfferRequest({ from, fromName: String(fromName || ''), kid: kid || '' }); }
      catch { approved = false; }
      if (!approved || this.destroyed || !this.getRawKey()) return;
    }
    this.sendHello(from).catch(() => {});
    this.startOffer(from).catch(() => this.closePeer(from, 'failed'));
  }

  handleHello({ from } = {}) {
    if (this.destroyed || !from) return;
    if (this.getRawKey()) return;
    this.onStatus('available');
  }

  async sendHello(to) {
    this.socket.emit(this.events.hello, { to, kid: this.expectedKid() || '' });
  }

  /** Evict the oldest peer when at capacity. Called before AND after the
   *  async ICE fetch (v15.23 review): two concurrent offers could both
   *  pass the pre-fetch check and overshoot MAX_PEERS. */
  _evictIfFull() {
    if (this.peers.size >= MAX_PEERS) {
      const oldest = this.peers.keys().next().value;
      if (oldest) this.closePeer(oldest, 'replaced');
    }
  }

  async startOffer(peerId) {
    if (this.destroyed || this.peers.has(peerId)) return;
    this._evictIfFull();
    const iceServers = await getIceServers();
    if (this.destroyed || this.peers.has(peerId)) return;
    this._evictIfFull();
    const pc = new RTCPeerConnection({ iceServers });
    const record = {
      peerId,
      pc,
      role: 'offer',
      channel: null,
      pendingCandidates: [],
      completed: false,
      timer: null,
      canSendKey: false
    };
    this.peers.set(peerId, record);
    record.timer = setTimeout(() => this.closePeer(peerId, 'timeout'), CONNECT_TIMEOUT_MS);

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.emitSignal(peerId, 'ice', { candidate: event.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
        if (!record.completed) this.closePeer(peerId, 'disconnected');
      }
    };

    const channel = pc.createDataChannel('hush-e2ee', { ordered: true });
    record.channel = channel;
    this.wireChannel(record);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.emitSignal(peerId, 'offer', { sdp: pc.localDescription.sdp, type: pc.localDescription.type });
  }

  async handleSignal({ from, kind, data } = {}) {
    if (this.destroyed || !from || from === this.socket.id || !data) return;
    if (kind === 'offer') {
      // Already unlocked: no need to answer another key offer.
      if (this.getRawKey()) return;
      await this.handleOffer(from, data);
      return;
    }
    const record = this.peers.get(from);
    if (!record) {
      // ICE often beats the offer through the relay; buffer it.
      if (kind === 'ice') this.queueIce(from, data.candidate);
      return;
    }
    if (kind === 'answer' && record.role === 'offer') {
      try {
        await record.pc.setRemoteDescription({ type: 'answer', sdp: String(data.sdp || '') });
        await this.flushIce(record);
      } catch {
        this.closePeer(from, 'failed');
      }
      return;
    }
    if (kind === 'ice') {
      await this.addIce(record, data.candidate);
    }
  }

  async handleOffer(peerId, data) {
    if (!E2eeKeyExchange.available()) return;
    this.closePeer(peerId, 'replaced');
    this._evictIfFull();
    const iceServers = await getIceServers();
    if (this.destroyed || this.peers.has(peerId)) return;
    this._evictIfFull();
    const pc = new RTCPeerConnection({ iceServers });
    const record = {
      peerId,
      pc,
      role: 'answer',
      channel: null,
      pendingCandidates: [],
      completed: false,
      timer: null,
      canSendKey: false
    };
    this.peers.set(peerId, record);
    record.timer = setTimeout(() => this.closePeer(peerId, 'timeout'), CONNECT_TIMEOUT_MS);

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.emitSignal(peerId, 'ice', { candidate: event.candidate.toJSON() });
    };
    pc.ondatachannel = (event) => {
      record.channel = event.channel;
      this.wireChannel(record);
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
        if (!record.completed) this.closePeer(peerId, 'disconnected');
      }
    };

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: String(data.sdp || '') });
      await this.flushIce(record);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.emitSignal(peerId, 'answer', {
        sdp: pc.localDescription.sdp, type: pc.localDescription.type
      });
    } catch {
      this.closePeer(peerId, 'failed');
    }
  }

  wireChannel(record) {
    const channel = record.channel;
    if (!channel) return;
    channel.onopen = async () => {
      if (record.role !== 'offer' || record.completed) return;
      // Only the side that offered the channel has the key to send.
      const rawKey = this.getRawKey();
      if (!rawKey) return;
      try {
        record.canSendKey = true;
        channel.send(JSON.stringify({
          v: 1,
          type: 'key',
          serverId: this.serverId,
          kid: this.expectedKid() || '',
          key: rawKey
        }));
        this.onStatus('sent');
      } catch { /* peer will time out */ }
    };
    channel.onmessage = async (event) => {
      if (record.completed || this.destroyed) return;
      if (typeof event.data !== 'string' || event.data.length > 4096) return;
      let payload;
      try { payload = JSON.parse(event.data); } catch { return; }
      if (payload?.v !== 1 || payload?.type !== 'key') return;
      if (payload.serverId !== this.serverId) return;
      const key = String(payload.key || '');
      if (!KEY_RE.test(key)) return;
      let fingerprint;
      try { fingerprint = await keyFingerprint(key); } catch { return; }
      const expected = this.expectedKid() || '';
      if (expected && fingerprint !== expected) return;
      if (payload.kid && payload.kid !== fingerprint) return;
      record.completed = true;
      clearTimeout(record.timer);
      this.onKey(key, fingerprint);
      this.closePeer(record.peerId, 'done');
    };
  }

  emitSignal(to, kind, data) {
    if (this.destroyed) return;
    this.socket.emit(this.events.signal, { to, kind, data });
  }

  queueIce(peerId, candidate) {
    if (!candidate) return;
    const list = this.pendingIce.get(peerId) || [];
    if (list.length < 32) list.push(candidate);
    this.pendingIce.set(peerId, list);
  }

  async flushIce(record) {
    const queued = this.pendingIce.get(record.peerId) || [];
    this.pendingIce.delete(record.peerId);
    for (const candidate of queued) await this.addIce(record, candidate);
  }

  async addIce(record, candidate) {
    if (!candidate || !record?.pc) return;
    const init = candidate.candidate
      ? { candidate: String(candidate.candidate), sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null, usernameFragment: candidate.usernameFragment }
      : candidate;
    if (!init.candidate) return;
    try { await record.pc.addIceCandidate(init); } catch { /* late/duplicate candidates are fine */ }
  }

  closePeer(peerId, reason = 'closed') {
    const record = this.peers.get(peerId);
    if (!record) return;
    this.peers.delete(peerId);
    this.pendingIce.delete(peerId);
    clearTimeout(record.timer);
    try { record.channel?.close(); } catch { /* ignore */ }
    try { record.pc.onicecandidate = null; record.pc.ondatachannel = null; record.pc.close(); } catch { /* ignore */ }
    if (!record.completed && reason === 'timeout') this.onStatus('timeout');
  }

  dispose() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.requestTimer);
    this.socket.off(this.events.need, this.handleNeed);
    this.socket.off(this.events.hello, this.handleHello);
    this.socket.off(this.events.signal, this.handleSignal);
    for (const peerId of [...this.peers.keys()]) this.closePeer(peerId, 'disposed');
    this.pendingIce.clear();
  }
}
