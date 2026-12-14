/**
 * Room/server key distribution epochs (v15.12).
 *
 * The server NEVER sees a raw room key. Clients wrap the room (group)
 * key separately for every member device — using that device's public
 * key — and hand the opaque wrapped blobs to this manager. When a
 * member leaves (or the user presses "rotate now"), the epoch advances
 * and every wrapped blob from the old epoch is destroyed, so a departed
 * member's device can never unwrap a later key even if it kept copies.
 *
 * State is in-memory per process (rooms themselves are in-memory too);
 * persistence would not survive the same restarts the rooms don't.
 */

const SCOPE_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const FINGERPRINT_RE = /^[a-f0-9]{32,128}$/i;
const WRAPPED_RE = /^[A-Za-z0-9+/=_.\-]{16,8192}$/;

export function cleanKeyScopeId(value) {
  const scope = String(value ?? '').trim();
  return SCOPE_RE.test(scope) ? scope : '';
}

export function cleanKeyFingerprint(value) {
  const fp = String(value ?? '').trim().toLowerCase();
  return FINGERPRINT_RE.test(fp) ? fp : '';
}

export function cleanWrappedKey(value) {
  const wrapped = String(value ?? '').trim();
  return WRAPPED_RE.test(wrapped) ? wrapped : '';
}

function keyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export class RoomKeyManager {
  constructor() {
    this.scopes = new Map();
  }

  #scope(scopeId, create = false) {
    let scope = this.scopes.get(scopeId);
    if (!scope && create) {
      scope = { epoch: 1, wrapped: new Map(), members: new Set(), updatedAt: Date.now() };
      this.scopes.set(scopeId, scope);
    }
    return scope;
  }

  getScope(scopeId) {
    const scope = this.#scope(cleanKeyScopeId(scopeId));
    return {
      scopeId: cleanKeyScopeId(scopeId),
      epoch: scope?.epoch || 1,
      members: scope ? [...scope.members] : []
    };
  }

  addMember(scopeId, fingerprint) {
    const scopeIdClean = cleanKeyScopeId(scopeId);
    const fp = cleanKeyFingerprint(fingerprint);
    if (!scopeIdClean || !fp) throw keyError('invalid-key-scope', 'A valid scope and fingerprint are required.');
    const scope = this.#scope(scopeIdClean, true);
    scope.members.add(fp);
    scope.updatedAt = Date.now();
    return { scopeId: scopeIdClean, epoch: scope.epoch, members: [...scope.members] };
  }

  putWrapped(scopeId, { epoch, forFingerprint, wrappedKey, fromFingerprint = '' } = {}) {
    const scopeIdClean = cleanKeyScopeId(scopeId);
    const fp = cleanKeyFingerprint(forFingerprint);
    const wrapped = cleanWrappedKey(wrappedKey);
    if (!scopeIdClean || !fp || !wrapped) {
      throw keyError('invalid-wrapped-key', 'A valid wrapped key for a device fingerprint is required.');
    }
    const scope = this.#scope(scopeIdClean, true);
    const wantedEpoch = Math.trunc(Number(epoch) || 0);
    if (wantedEpoch !== scope.epoch) {
      throw keyError('stale-epoch', `Wrapped keys must target the current epoch (${scope.epoch}).`);
    }
    scope.wrapped.set(fp, wrapped);
    scope.members.add(fp);
    const from = cleanKeyFingerprint(fromFingerprint);
    if (from) scope.members.add(from);
    scope.updatedAt = Date.now();
    return { scopeId: scopeIdClean, epoch: scope.epoch, forFingerprint: fp };
  }

  getWrapped(scopeId, fingerprint, epoch) {
    const scope = this.#scope(cleanKeyScopeId(scopeId));
    const fp = cleanKeyFingerprint(fingerprint);
    if (!scope || !fp) return null;
    if (epoch !== undefined && Math.trunc(Number(epoch) || 0) !== scope.epoch) return null;
    const wrappedKey = scope.wrapped.get(fp);
    return wrappedKey ? { scopeId: cleanKeyScopeId(scopeId), epoch: scope.epoch, wrappedKey } : null;
  }

  /** Advance the epoch and destroy every wrapped key from the old one. */
  rotate(scopeId, { memberFingerprint = '' } = {}) {
    const scopeIdClean = cleanKeyScopeId(scopeId);
    if (!scopeIdClean) throw keyError('invalid-key-scope', 'A valid scope is required.');
    const scope = this.#scope(scopeIdClean, true);
    const leaving = cleanKeyFingerprint(memberFingerprint);
    if (leaving) scope.members.delete(leaving);
    scope.epoch += 1;
    scope.wrapped.clear();
    scope.updatedAt = Date.now();
    return { scopeId: scopeIdClean, epoch: scope.epoch, members: [...scope.members], rotatedFor: leaving || null };
  }

  removeMemberAndRotate(scopeId, fingerprint) {
    return this.rotate(scopeId, { memberFingerprint: fingerprint });
  }

  /** Destroy wrapped blobs addressed to any of these fingerprints (device revoked / account rotated). */
  clearForFingerprints(fingerprints = []) {
    let removed = 0;
    for (const fpRaw of fingerprints) {
      const fp = cleanKeyFingerprint(fpRaw);
      if (!fp) continue;
      for (const scope of this.scopes.values()) {
        if (scope.wrapped.delete(fp)) removed += 1;
        scope.members.delete(fp);
      }
    }
    return removed;
  }

  stats() {
    let wrapped = 0;
    for (const scope of this.scopes.values()) wrapped += scope.wrapped.size;
    return { scopes: this.scopes.size, wrappedKeys: wrapped };
  }
}
