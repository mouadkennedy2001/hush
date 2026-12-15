import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

import { createHushServer } from '../src/app.js';
import {
  createAccountService, cleanSigningPublicKey, deviceProofMessage
} from '../src/accounts.js';
import { SupabaseAccountStore, emptyAccountState } from '../src/account-store.js';
import { LocalHushStoreStore } from '../src/store-store.js';
import { AnonymizedMetrics } from '../src/metrics.js';
import { flushSecretWrites, peekSecret } from '../public/js/secret-vault.js';
import { bytesToBase64Url, base64UrlToBytes } from '../public/js/e2ee.js';
import {
  getOrCreateDeviceKeys, signDeviceProofMessage, ensureDeviceProofToken
} from '../public/js/device-keys.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const PUB = 'A'.repeat(88);
const DEVICE_ID = 'device-proof-001';

/* ---------- fake IndexedDB + localStorage for the client identity ---------- */

const idbDatabases = new Map();

function fakeRequest() {
  return { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
}
function succeedRequest(req, result) {
  queueMicrotask(() => {
    req.result = result;
    req.onsuccess?.({ target: req });
  });
}
function makeStoreApi(records, tx) {
  return {
    getAllKeys() {
      const req = fakeRequest();
      succeedRequest(req, [...records.keys()]);
      return req;
    },
    getAll() {
      const req = fakeRequest();
      succeedRequest(req, [...records.values()]);
      return req;
    },
    get(key) {
      const req = fakeRequest();
      succeedRequest(req, records.get(key));
      return req;
    },
    put(value, key) {
      const req = fakeRequest();
      queueMicrotask(() => {
        records.set(key, value);
        req.result = key;
        req.onsuccess?.({ target: req });
        tx.oncomplete?.();
      });
      return req;
    },
    delete(key) {
      const req = fakeRequest();
      queueMicrotask(() => {
        records.delete(key);
        req.result = undefined;
        req.onsuccess?.({ target: req });
        tx.oncomplete?.();
      });
      return req;
    }
  };
}
function makeDatabase(stores) {
  return {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return makeStoreApi(stores.get(name), { oncomplete: null });
    },
    transaction(storeName) {
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      tx.objectStore = () => makeStoreApi(stores.get(storeName), tx);
      return tx;
    },
    close() {}
  };
}
globalThis.indexedDB = {
  open(name) {
    const req = fakeRequest();
    queueMicrotask(() => {
      const existed = idbDatabases.has(name);
      if (!existed) idbDatabases.set(name, new Map());
      req.result = makeDatabase(idbDatabases.get(name));
      if (!existed) req.onupgradeneeded?.({ target: req });
      req.onsuccess?.({ target: req });
    });
    return req;
  }
};

const lsData = new Map([[ 'hush:device', DEVICE_ID ]]);
globalThis.localStorage = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'getItem') return (key) => (lsData.has(key) ? lsData.get(key) : null);
    if (prop === 'setItem') return (key, value) => { lsData.set(key, String(value)); };
    if (prop === 'removeItem') return (key) => { lsData.delete(key); };
    if (prop === 'clear') return () => { lsData.clear(); };
    if (prop === 'key') return (index) => [...lsData.keys()][index] ?? null;
    if (prop === 'length') return lsData.size;
    if (typeof prop === 'string' && lsData.has(prop)) return lsData.get(prop);
    return undefined;
  },
  ownKeys: () => [...lsData.keys()],
  getOwnPropertyDescriptor(_target, prop) {
    return lsData.has(prop)
      ? { enumerable: true, configurable: true, value: lsData.get(prop) }
      : undefined;
  },
  has: (_target, prop) => lsData.has(prop)
});

function vaultRecords() {
  return idbDatabases.get('hush-secrets')?.get('secrets') || new Map();
}

/* ---------- signing-key helpers (Node side) ---------- */

function makeSigningKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
  return { publicKey: raw.toString('base64url'), privateKey, raw };
}

function signWith(privateKey, message) {
  return cryptoSign('sha256', Buffer.from(message, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363'
  }).toString('base64url');
}

test('v15.26 cleanSigningPublicKey accepts a real P-256 point and rejects junk', () => {
  const key = makeSigningKey();
  assert.equal(key.raw.length, 65);
  assert.equal(cleanSigningPublicKey(key.publicKey), key.publicKey);
  assert.equal(cleanSigningPublicKey(`${key.publicKey}==`), key.publicKey, 'padding tolerated');
  const wrongPrefix = Buffer.concat([Buffer.from([0x05]), key.raw.subarray(1)]).toString('base64url');
  assert.equal(cleanSigningPublicKey(wrongPrefix), '', 'non-0x04 prefix rejected');
  assert.equal(cleanSigningPublicKey('A'.repeat(87)), '', 'zero point rejected');
  assert.equal(cleanSigningPublicKey('short'), '');
  assert.equal(cleanSigningPublicKey('!!not-base64!!'), '');
  assert.equal(cleanSigningPublicKey(''), '');
});

/* ---------- HTTP server harness ---------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1526-http-'));
  const dataDir = path.join(dir, 'data');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const metrics = new AnonymizedMetrics();
  const accounts = createAccountService({
    dataDir: path.join(dir, 'accounts'), env: {}, log: { warn() {} }, metrics
  });
  const hush = await createHushServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    uploadsDir: path.join(dir, 'uploads'),
    hushStore,
    accountService: accounts,
    metrics
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${address.port}`, accounts, hush };
}

const postJson = async (url, body, headers = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

async function challengeAndVerify(url, deviceId, signingKey, purpose = 'device-actions') {
  const challenge = await postJson(`${url}/api/device-proofs/challenge`, { deviceId, purpose });
  assert.equal(challenge.status, 200, `challenge issued: ${JSON.stringify(challenge.data)}`);
  const signature = signWith(signingKey.privateKey, challenge.data.message);
  const verified = await postJson(`${url}/api/device-proofs/verify`, {
    deviceId, nonce: challenge.data.nonce, signature
  });
  assert.equal(verified.status, 200, `verify accepted: ${JSON.stringify(verified.data)}`);
  return verified.data;
}

test('v15.26 HTTP: enrolled device proves itself; store writes then require the proof', async (t) => {
  const { url, accounts } = await makeServer(t);
  const signingA = makeSigningKey();
  const signingB = makeSigningKey();
  const password = 'sup3r-secret-password';

  const registered = await postJson(`${url}/api/accounts/register`, {
    email: 'proof@example.com',
    password,
    deviceId: DEVICE_ID,
    fingerprint: FP_A,
    publicKey: PUB,
    signingPublicKey: signingA.publicKey,
    deviceLabel: 'Proof laptop'
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.data.device.signingPublicKey, signingA.publicKey);
  assert.equal(registered.data.device.signingReady, true);

  // Challenge → sign the canonical message → verify → proof token.
  const proof = await challengeAndVerify(url, DEVICE_ID, signingA, 'store-write');
  assert.ok(proof.proofToken && proof.proofToken.length >= 32);
  assert.equal(accounts.validateDeviceProof(proof.proofToken, { deviceId: DEVICE_ID }), true);
  assert.equal(accounts.validateDeviceProof(proof.proofToken, { deviceId: 'device-other-001' }), false);
  assert.equal(accounts.validateDeviceProof('garbage-token', { deviceId: DEVICE_ID }), false);

  // Without the proof the store write is refused; with it, accepted.
  const denied = await postJson(`${url}/api/store/${DEVICE_ID}/profile`, { displayName: 'No Proof' });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error, 'device-proof-required');

  const allowed = await postJson(
    `${url}/api/store/${DEVICE_ID}/profile`,
    { displayName: 'With Proof' },
    { 'X-Hush-Device-Proof': proof.proofToken }
  );
  assert.equal(allowed.status, 200, `proof accepted: ${JSON.stringify(allowed.data)}`);
  assert.equal(allowed.data.profile.displayName, 'With Proof');

  // A device that never enrolled a signing key keeps the legacy path.
  const legacy = await postJson(`${url}/api/store/device-legacy-001/profile`, { displayName: 'Legacy' });
  assert.equal(legacy.status, 200, `legacy device unaffected: ${JSON.stringify(legacy.data)}`);

  // A wrong signature burns the nonce: even the correct signature
  // cannot replay it afterwards.
  const challenge = await postJson(`${url}/api/device-proofs/challenge`, { deviceId: DEVICE_ID });
  assert.equal(challenge.status, 200);
  const wrongSig = signWith(signingB.privateKey, challenge.data.message);
  const wrong = await postJson(`${url}/api/device-proofs/verify`, {
    deviceId: DEVICE_ID, nonce: challenge.data.nonce, signature: wrongSig
  });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.data.error, 'invalid-device-proof');
  const rightSig = signWith(signingA.privateKey, challenge.data.message);
  const replay = await postJson(`${url}/api/device-proofs/verify`, {
    deviceId: DEVICE_ID, nonce: challenge.data.nonce, signature: rightSig
  });
  assert.equal(replay.status, 401, 'a consumed nonce can never be replayed');

  // Unknown device and enrolled-key-less device get precise errors.
  const unknown = await postJson(`${url}/api/device-proofs/challenge`, { deviceId: 'device-unknown-1' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.error, 'device-not-found');
  await accounts.registerGuestDeviceKey({
    deviceId: 'device-plain-001', fingerprint: FP_B, publicKey: PUB
  });
  const plain = await postJson(`${url}/api/device-proofs/challenge`, { deviceId: 'device-plain-001' });
  assert.equal(plain.status, 409);
  assert.equal(plain.data.error, 'device-signing-key-required');

  // Same-account sign-in may rotate the signing key; outstanding
  // proofs die immediately and the new key takes over.
  await accounts.login({
    email: 'proof@example.com',
    password,
    deviceId: DEVICE_ID,
    fingerprint: FP_A,
    publicKey: PUB,
    signingPublicKey: signingB.publicKey
  });
  assert.equal(accounts.validateDeviceProof(proof.proofToken, { deviceId: DEVICE_ID }), false, 'rotation kills old proofs');
  const deniedAfterRotation = await postJson(
    `${url}/api/store/${DEVICE_ID}/profile`,
    { displayName: 'Stale Proof' },
    { 'X-Hush-Device-Proof': proof.proofToken }
  );
  assert.equal(deniedAfterRotation.status, 403);
  const proofB = await challengeAndVerify(url, DEVICE_ID, signingB);
  const allowedB = await postJson(
    `${url}/api/store/${DEVICE_ID}/profile`,
    { displayName: 'Rotated Proof' },
    { 'X-Hush-Device-Proof': proofB.proofToken }
  );
  assert.equal(allowedB.status, 200);

  // Revoking the device kills proofs and challenges fail closed.
  await accounts.revokeDevice(registered.data.account.id, DEVICE_ID);
  assert.equal(accounts.validateDeviceProof(proofB.proofToken, { deviceId: DEVICE_ID }), false);
  const revoked = await postJson(`${url}/api/device-proofs/challenge`, { deviceId: DEVICE_ID });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.data.error, 'device-revoked');
});

test('v15.26 guest enrollment: the unauthenticated path can add but never swap a signing key', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1526-guest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} } });
  const signingA = makeSigningKey();
  const signingB = makeSigningKey();

  const first = await accounts.registerGuestDeviceKey({
    deviceId: 'device-guestsign1', fingerprint: FP_A, publicKey: PUB, signingPublicKey: signingA.publicKey
  });
  assert.equal(first.signingPublicKey, signingA.publicKey);
  assert.equal(accounts.deviceRequiresProof('device-guestsign1'), true);

  // Repeating the same enrollment is idempotent…
  const again = await accounts.registerGuestDeviceKey({
    deviceId: 'device-guestsign1', fingerprint: FP_A, publicKey: PUB, signingPublicKey: signingA.publicKey
  });
  assert.equal(again.signingPublicKey, signingA.publicKey);

  // …but swapping in a different key through the guest path is not.
  await assert.rejects(
    () => accounts.registerGuestDeviceKey({
      deviceId: 'device-guestsign1', fingerprint: FP_A, publicKey: PUB, signingPublicKey: signingB.publicKey
    }),
    (error) => error.code === 'device-key-conflict'
  );
  assert.equal(accounts._state.devices['device-guestsign1'].signingPublicKey, signingA.publicKey, 'stored key untouched');
});

test('v15.26 HTTP: a signed-in session enrolls its signing key via /api/device-keys', async (t) => {
  const { url } = await makeServer(t);
  const signing = makeSigningKey();
  const registered = await postJson(`${url}/api/accounts/register`, {
    email: 'enroll@example.com',
    password: 'sup3r-secret-password',
    deviceId: 'device-enroll-01',
    fingerprint: FP_A,
    publicKey: PUB,
    deviceLabel: 'Enroller'
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.data.device.signingReady, false);

  const before = await postJson(`${url}/api/device-proofs/challenge`, { deviceId: 'device-enroll-01' });
  assert.equal(before.status, 409);

  const enrolled = await postJson(
    `${url}/api/device-keys`,
    {
      deviceId: 'device-enroll-01',
      fingerprint: FP_A,
      publicKey: PUB,
      signingPublicKey: signing.publicKey
    },
    { Authorization: `Bearer ${registered.data.token}` }
  );
  assert.equal(enrolled.status, 201, `enrollment accepted: ${JSON.stringify(enrolled.data)}`);
  assert.equal(enrolled.data.device.signingPublicKey, signing.publicKey);
  assert.equal(enrolled.data.device.accountId, registered.data.account.id);

  const proof = await challengeAndVerify(url, 'device-enroll-01', signing);
  assert.ok(proof.proofToken);

  // A second account cannot take over the enrolled device identity.
  const other = await postJson(`${url}/api/accounts/register`, {
    email: 'other@example.com',
    password: 'sup3r-secret-password',
    deviceId: 'device-other-002',
    fingerprint: FP_B,
    publicKey: PUB,
    deviceLabel: 'Other'
  });
  assert.equal(other.status, 201);
  const hijack = await postJson(
    `${url}/api/device-keys`,
    {
      deviceId: 'device-enroll-01',
      fingerprint: FP_A,
      publicKey: PUB,
      signingPublicKey: makeSigningKey().publicKey
    },
    { Authorization: `Bearer ${other.data.token}` }
  );
  assert.equal(hijack.status, 409);
  assert.equal(hijack.data.error, 'device-key-conflict');
});

/* ---------- Supabase persistence mapping ---------- */

function fakeSupabaseClient() {
  const tables = {
    hush_account_profiles: new Map(),
    hush_account_sessions: new Map(),
    hush_account_devices: new Map(),
    hush_account_email_tokens: new Map()
  };
  const keyOf = (table, row) => row.user_id || row.token_hash || row.device_id;
  return {
    tables,
    from(table) {
      return {
        select: () => ({ limit: async () => ({ data: [...tables[table].values()], error: null }) }),
        upsert: async (rows) => {
          for (const row of rows) tables[table].set(keyOf(table, row), row);
          return { error: null };
        },
        delete: () => ({ in: async () => ({ error: null }) })
      };
    }
  };
}

test('v15.26 SupabaseAccountStore round-trips signing_public_key', async () => {
  const client = fakeSupabaseClient();
  const signing = makeSigningKey();
  const state = emptyAccountState();
  const store = new SupabaseAccountStore({ client, log: { warn() {} }, state });
  await store.init();
  state.devices[DEVICE_ID] = {
    deviceId: DEVICE_ID,
    accountId: null,
    fingerprint: FP_A,
    publicKey: PUB,
    signingPublicKey: signing.publicKey,
    label: 'Hush device',
    revokedAt: null,
    firstSeenAt: Date.now(),
    lastSeenAt: Date.now()
  };
  await store.save();
  await flushSecretWrites();
  assert.equal(
    client.tables.hush_account_devices.get(DEVICE_ID)?.signing_public_key,
    signing.publicKey,
    'signing key persisted to the devices row'
  );

  const state2 = emptyAccountState();
  const store2 = new SupabaseAccountStore({ client, log: { warn() {} }, state: state2 });
  await store2.init();
  assert.equal(state2.devices[DEVICE_ID]?.signingPublicKey, signing.publicKey, 'signing key reloaded');
  assert.equal(state2.guestKeys[FP_A]?.signingPublicKey, signing.publicKey, 'guest index carries it too');
});

/* ---------- client identity + proof flow ---------- */

test('v15.26 client: signing key is generated non-exportable in the vault and signs verifiably', async () => {
  const keys = await getOrCreateDeviceKeys();
  assert.equal(keys.signingPublicRaw.length, 87, 'raw P-256 point, base64url');
  assert.equal(keys.signingPublicRaw, cleanSigningPublicKey(keys.signingPublicRaw), 'server accepts the enrolled form');
  assert.ok(keys.signingPrivateKey, 'signing private key materialized');
  assert.equal(keys.signingPrivateKey.extractable, false, 'signing private key is non-exportable');
  assert.deepEqual([...keys.signingPrivateKey.usages], ['sign']);
  assert.ok(keys.signingFingerprint && /^[a-f0-9]{64}$/.test(keys.signingFingerprint));

  const record = vaultRecords().get('device-signing-keys');
  assert.ok(record?.privateKey, 'vault record holds the signing CryptoKey');
  assert.equal(record.privateKey.extractable, false);
  assert.equal(record.privateJwk, undefined, 'no JWK material in the vault record');
  assert.equal(lsData.has('hush:device-signing-keys'), false, 'nothing written to localStorage');

  await assert.rejects(
    () => globalThis.crypto.subtle.exportKey('jwk', keys.signingPrivateKey),
    'exporting the signing private key must fail'
  );

  const again = await getOrCreateDeviceKeys();
  assert.equal(again.signingPublicRaw, keys.signingPublicRaw, 'same signing identity across loads');
  assert.equal(again.fingerprint, keys.fingerprint, 'ECDH identity unchanged');

  const message = deviceProofMessage({ deviceId: DEVICE_ID, purpose: 'store-write', nonce: 'test-nonce-1' });
  const signature = await signDeviceProofMessage(message, { keys });
  assert.equal(base64UrlToBytes(signature).length, 64, 'raw ES256 signature');
  const publicKey = await globalThis.crypto.subtle.importKey(
    'raw', base64UrlToBytes(keys.signingPublicRaw),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
  );
  const verified = await globalThis.crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    publicKey,
    base64UrlToBytes(signature),
    new TextEncoder().encode(message)
  );
  assert.equal(verified, true, 'signature verifies against the enrolled public key');
  void peekSecret;
});

test('v15.26 client: ensureDeviceProofToken registers once when unenrolled, then caches', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1526-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} } });
  const keys = await getOrCreateDeviceKeys();

  await accounts.registerGuestDeviceKey({
    deviceId: DEVICE_ID,
    fingerprint: keys.fingerprint,
    publicKey: keys.publicRaw,
    signingPublicKey: keys.signingPublicRaw
  });
  // Simulate a server that has never seen this device.
  delete accounts._state.devices[DEVICE_ID];
  delete accounts._state.guestKeys[keys.fingerprint];

  const calls = { challenge: 0, verify: 0, register: 0 };
  const respond = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (url === '/api/device-proofs/challenge') {
      calls.challenge += 1;
      try {
        return respond(200, { ok: true, ...(await accounts.createDeviceProofChallenge(body)) });
      } catch (error) {
        return respond(error.code === 'device-not-found' ? 404 : 400, { error: error.code });
      }
    }
    if (url === '/api/device-proofs/verify') {
      calls.verify += 1;
      try {
        return respond(200, { ok: true, ...(await accounts.verifyDeviceProof(body)) });
      } catch (error) {
        return respond(401, { error: error.code || 'invalid-device-proof' });
      }
    }
    if (url === '/api/device-keys') {
      calls.register += 1;
      const device = await accounts.registerGuestDeviceKey(body);
      return respond(201, { ok: true, device });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  try {
    const token = await ensureDeviceProofToken({ force: true });
    assert.ok(token, 'proof token minted through the auto-register retry');
    assert.equal(calls.register, 1, 'device keys registered exactly once');
    assert.equal(calls.challenge, 2, 'challenge retried after registration');
    assert.equal(calls.verify, 1);
    assert.equal(accounts.validateDeviceProof(token, { deviceId: DEVICE_ID }), true);

    const cached = await ensureDeviceProofToken();
    assert.equal(cached, token, 'second call reuses the cached token');
    assert.equal(calls.challenge, 2, 'no extra round trips while cached');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------- wiring + migration ---------- */

test('v15.26 wiring: proof headers ride store/designer/profile writes; migration adds the column under RLS', async () => {
  const app = await read('src/app.js');
  assert.match(app, /POST \/api\/device-proofs\/challenge|device-proofs\/challenge/, 'challenge route mounted');
  assert.match(app, /device-proofs\/verify/, 'verify route mounted');
  assert.match(app, /requireDeviceProofIfRegistered/, 'guard defined');
  assert.match(app, /profiles\/:id\/picture', profileUploadLimit, requireDeviceProofIfRegistered/, 'profile picture guarded');
  assert.match(app, /storeWriteLimit, requireDeviceProofIfRegistered, async/, 'store writes guarded');

  const store = await read('public/js/store.js');
  assert.match(store, /ensureDeviceProofToken/, 'store page fetches proofs');
  assert.match(store, /X-Hush-Device-Proof/, 'store page sends the header');
  const designer = await read('public/js/designer.js');
  assert.match(designer, /ensureDeviceProofToken/, 'designer fetches proofs');
  assert.match(designer, /X-Hush-Device-Proof/, 'designer sends the header');
  const profileStore = await read('public/js/profile-store.js');
  assert.match(profileStore, /deviceProofHeaders/, 'profile uploads carry proofs');

  const deviceKeys = await read('public/js/device-keys.js');
  assert.match(deviceKeys, /device-signing-keys/, 'signing record lives in the vault');
  assert.match(deviceKeys, /SIGN_USAGES/, 'signing-only usages');
  assert.match(deviceKeys, /signingPublicKey: keys\.signingPublicRaw/, 'registration enrolls the signing key');

  const migration = await read('supabase/migrations/20261217000000_hush_device_signing_keys.sql');
  assert.match(migration, /signing_public_key text not null default ''/, 'column added idempotently');
  assert.match(migration, /enable row level security/, 'RLS stays on');
});

/* ---------------- version pins ---------------- */

test('v15.26 version pins: 15.27.0 everywhere, shell v29, libraries log untouched', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.27.0');
  assert.match(await read('src/constants.js'), /HUSH_VERSION = '15\.27\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.27.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.27\.0:/, 'newest entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.27\.0:/, 'Arabic title matches');
  assert.equal(changelog.entries[0].kind, 'feature');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries[0].pointsEn.length >= 3);
  assert.match(changelog.entries[1].titleEn, /^v15\.26\.0:/, 'previous entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.23.0', 'no library changes this batch');
  assert.equal(libs.entries[0].library, 'designer');
  assert.match(await read('desktop/src-tauri/Cargo.toml'), /version = "15\.27\.0"/);
  assert.equal((await readJson('desktop/src-tauri/tauri.conf.json')).version, '15.27.0');
  assert.match(await read('public/sw.js'), /hush-shell-v30/, 'SW shell bumped');
});
