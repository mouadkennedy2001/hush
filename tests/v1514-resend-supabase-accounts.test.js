import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { LocalHushStoreStore } from '../src/store-store.js';
import { createHushServer } from '../src/app.js';
import { createAccountService } from '../src/accounts.js';
import { createEmailService, DEFAULT_RESEND_FROM } from '../src/email.js';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')), '..');
const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
const readJson = async (rel) => JSON.parse(await read(rel));

const FP_A = 'a'.repeat(64);
const PUB = 'A'.repeat(88);
const PASSWORD = 'sup3r-secret-password';

/* ---------------- Resend mailer (unit) ---------------- */

test('v15.14 email: without RESEND_API_KEY sends are skipped, never thrown', async () => {
  const warnings = [];
  const mailer = createEmailService({ env: {}, log: { warn: (m) => warnings.push(m) } });
  assert.equal(mailer.configured, false);
  assert.equal(mailer.from, DEFAULT_RESEND_FROM);
  const result = await mailer.send({ to: 'user@example.com', subject: 'Hi', text: 'x', html: '<p>x</p>' });
  assert.deepEqual(result, { sent: false, skipped: true, reason: 'not-configured' });
  assert.ok(warnings.some((w) => w.includes('RESEND_API_KEY')), 'operator is told mail is unconfigured');
});

test('v15.14 email: configured mailer POSTs to Resend with Idempotency-Key and defaults', async () => {
  const calls = [];
  const mailer = createEmailService({
    env: { RESEND_API_KEY: 're_test_key' },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, status: 200, json: async () => ({ id: 'email-123' }) };
    },
    log: { warn() {} }
  });
  assert.equal(mailer.configured, true);
  const result = await mailer.sendVerificationEmail({ email: 'user@example.com', link: 'https://hush.example.com/?verifyToken=abc123' });
  assert.equal(result.sent, true);
  assert.equal(result.id, 'email-123');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer re_test_key');
  assert.ok(calls[0].options.headers['Idempotency-Key'], 'idempotency key present');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.from, 'Hush <onboarding@resend.dev>');
  assert.deepEqual(body.to, ['user@example.com']);
  assert.match(body.subject, /Verify your Hush email/);
  assert.ok(body.text.includes('verifyToken=abc123'), 'link in text body');
  assert.ok(body.html.includes('dir="rtl"'), 'Arabic copy included');
});

test('v15.14 email: upstream failure degrades quietly; bad RESEND_FROM falls back', async () => {
  const mailer = createEmailService({
    env: { RESEND_API_KEY: 're_test_key', RESEND_FROM: 'not an address' },
    fetchImpl: async () => ({ ok: false, status: 422, json: async () => ({ message: 'bad' }) }),
    log: { warn() {} }
  });
  assert.equal(mailer.from, DEFAULT_RESEND_FROM);
  const result = await mailer.sendPasswordResetEmail({ email: 'user@example.com', link: 'https://h.example/?resetToken=x' });
  assert.equal(result.sent, false);
  assert.equal(result.status, 422);
});

/* ---------------- Fake mailer + fake Supabase client ---------------- */

function fakeMailer() {
  const sent = [];
  return {
    configured: true,
    sent,
    async sendVerificationEmail({ email, link }) { sent.push({ kind: 'verify', email, link }); return { sent: true }; },
    async sendPasswordResetEmail({ email, link }) { sent.push({ kind: 'reset', email, link }); return { sent: true }; }
  };
}
const tokenFrom = (link, param) => new URL(link, 'https://hush.test').searchParams.get(param);

class FakeSupabase {
  constructor({ schemaMissing = false } = {}) {
    this.tables = {
      hush_account_profiles: new Map(),
      hush_account_sessions: new Map(),
      hush_account_devices: new Map(),
      hush_account_email_tokens: new Map()
    };
    this.schemaMissing = schemaMissing;
  }

  from(table) {
    const self = this;
    const rows = () => [...self.tables[table].values()];
    const builder = {
      select() { return builder; },
      limit() {
        return Promise.resolve(self.schemaMissing
          ? { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${table}'` } }
          : { data: rows().map((r) => ({ ...r })), error: null });
      },
      async upsert(newRows) {
        const keyOf = (r) => r.user_id || r.token_hash || r.device_id;
        for (const row of newRows) self.tables[table].set(keyOf(row), { ...row });
        return { data: null, error: null };
      }
    };
    return builder;
  }

  dump() { return JSON.stringify([...Object.values(this.tables)].map((m) => [...m.values()])); }
}

/* ---------------- Account service: verify + reset (local backend) ---------------- */

test('v15.14 local flow: register mails a hashed single-use verification token', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-verify-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const mailer = fakeMailer();
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} }, emailService: mailer });
  await accounts.init();

  const registered = await accounts.register({
    email: 'verify@example.com', password: PASSWORD, deviceId: 'device-alpha-001',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });
  assert.equal(registered.account.emailVerified, false);
  assert.equal(mailer.sent.length, 1);
  assert.equal(mailer.sent[0].kind, 'verify');
  const raw = tokenFrom(mailer.sent[0].link, 'verifyToken');
  assert.ok(raw && raw.length >= 32);
  // Only the SHA-256 hash is at rest — the raw token appears nowhere in state.
  assert.ok(!JSON.stringify(accounts._state).includes(raw), 'raw verify token never stored');
  assert.equal(Object.keys(accounts._state.emailTokens).length, 1);

  await assert.rejects(() => accounts.verifyEmail({ token: 'wrong-token-value-here' }), (e) => e.code === 'invalid-token');
  const verified = await accounts.verifyEmail({ token: raw });
  assert.equal(verified.account.emailVerified, true);
  await assert.rejects(() => accounts.verifyEmail({ token: raw }), (e) => e.code === 'invalid-token', 'single-use');
});

test('v15.14 local flow: forgot is generic, reset revokes every session and rotates the password', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-reset-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const mailer = fakeMailer();
  const accounts = createAccountService({ dataDir: dir, env: {}, log: { warn() {} }, emailService: mailer });
  await accounts.init();
  const registered = await accounts.register({
    email: 'resetme@example.com', password: PASSWORD, deviceId: 'device-alpha-001',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });
  mailer.sent.length = 0;

  // Unknown email: same generic result, no mail sent.
  assert.deepEqual(await accounts.requestPasswordReset('nobody@example.com', { baseUrl: 'https://hush.test' }), { ok: true });
  assert.equal(mailer.sent.length, 0);
  // Known email: generic result + exactly one reset mail.
  assert.deepEqual(await accounts.requestPasswordReset('resetme@example.com', { baseUrl: 'https://hush.test' }), { ok: true });
  assert.equal(mailer.sent.length, 1);
  const raw = tokenFrom(mailer.sent[0].link, 'resetToken');
  assert.ok(raw);
  assert.ok(!JSON.stringify(accounts._state).includes(raw), 'raw reset token never stored');

  // Weak password is rejected before the token is consumed.
  await assert.rejects(() => accounts.resetPassword({ token: raw, password: 'short' }), (e) => e.code === 'weak-password');
  // A new request invalidates the previous token.
  await accounts.requestPasswordReset('resetme@example.com', { baseUrl: 'https://hush.test' });
  const raw2 = tokenFrom(mailer.sent.at(-1).link, 'resetToken');
  await assert.rejects(() => accounts.resetPassword({ token: raw, password: 'brand-new-password-2' }), (e) => e.code === 'invalid-token');

  await accounts.resetPassword({ token: raw2, password: 'brand-new-password-2' });
  // Old session died with the reset.
  assert.equal(await accounts.validateSession(registered.token, { deviceId: 'device-alpha-001' }), null);
  // Old password fails, new one works.
  await assert.rejects(
    () => accounts.login({ email: 'resetme@example.com', password: PASSWORD, deviceId: 'device-alpha-001' }),
    (e) => e.code === 'invalid-credentials'
  );
  const relogin = await accounts.login({ email: 'resetme@example.com', password: 'brand-new-password-2', deviceId: 'device-alpha-001' });
  assert.ok(relogin.token);
  // Token reuse rejected.
  await assert.rejects(() => accounts.resetPassword({ token: raw2, password: 'another-new-password-3' }), (e) => e.code === 'invalid-token');
});

test('v15.14 restart regression: local accounts survive a service restart (in-place state fix)', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-restart-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const mailer = fakeMailer();
  const first = createAccountService({ dataDir: dir, env: {}, log: { warn() {} }, emailService: mailer });
  await first.init();
  await first.register({
    email: 'survive@example.com', password: PASSWORD, deviceId: 'device-alpha-001',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });

  const second = createAccountService({ dataDir: dir, env: {}, log: { warn() {} }, emailService: mailer });
  await second.init();
  const login = await second.login({ email: 'survive@example.com', password: PASSWORD, deviceId: 'device-alpha-001' });
  assert.ok(login.token, 'account persisted across restart');
});

/* ---------------- Supabase persistence ---------------- */

test('v15.14 supabase persistence: state mirrors to Postgres and reloads after restart', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-supa-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const client = new FakeSupabase();
  const mailer = fakeMailer();
  const first = createAccountService({
    dataDir: path.join(dir, 'a'), env: {}, log: { warn() {} },
    emailService: mailer, accountStoreClient: client
  });
  await first.init();
  assert.equal(first.persistence, 'supabase');
  const registered = await first.register({
    email: 'cloud@example.com', password: PASSWORD, deviceId: 'device-alpha-001',
    fingerprint: FP_A, publicKey: PUB, baseUrl: 'https://hush.test'
  });
  assert.ok(client.tables.hush_account_profiles.size >= 1, 'profile row upserted');
  assert.ok(client.tables.hush_account_sessions.size >= 1, 'session row upserted');
  assert.ok(client.tables.hush_account_devices.size >= 1, 'device row upserted');
  const dump = client.dump();
  assert.ok(!dump.includes(PASSWORD), 'plaintext password never reaches Postgres');
  assert.ok(dump.includes('scrypt:'), 'only the scrypt hash is stored');
  assert.ok(!dump.includes(registered.token), 'raw session token never reaches Postgres');

  // Simulate a Render restart/redeploy: brand-new service, same Postgres.
  const second = createAccountService({
    dataDir: path.join(dir, 'b'), env: {}, log: { warn() {} },
    emailService: mailer, accountStoreClient: client
  });
  await second.init();
  const session = await second.validateSession(registered.token, { deviceId: 'device-alpha-001' });
  assert.ok(session, 'session survives restart via Postgres');
  const login = await second.login({ email: 'cloud@example.com', password: PASSWORD, deviceId: 'device-alpha-001' });
  assert.ok(login.token, 'login works after restart');
});

test('v15.14 supabase persistence: missing schema falls back to the local file with a warning', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-fallback-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const warnings = [];
  const accounts = createAccountService({
    dataDir: dir, env: {}, log: { warn: (m) => warnings.push(m) },
    emailService: fakeMailer(), accountStoreClient: new FakeSupabase({ schemaMissing: true })
  });
  await accounts.init();
  assert.equal(accounts.persistence, 'local');
  assert.ok(warnings.some((w) => w.includes('20261215000000')), 'operator told which migration to apply');
  const registered = await accounts.register({
    email: 'fallback@example.com', password: PASSWORD, deviceId: 'device-alpha-001', fingerprint: FP_A, publicKey: PUB
  });
  assert.ok(registered.token, 'local fallback keeps working');
});

/* ---------------- HTTP end to end ---------------- */

async function makeServer(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-1514-http-'));
  const dataDir = path.join(dir, 'data');
  const hushStore = new LocalHushStoreStore({ dataDir, log: { warn() {} } });
  const mailer = fakeMailer();
  const accountService = createAccountService({
    dataDir: path.join(dir, 'accounts'), env: {}, log: { warn() {} }, emailService: mailer
  });
  const hush = await createHushServer({
    port: 0, host: '127.0.0.1', dataDir,
    uploadsDir: path.join(dir, 'uploads'), hushStore, accountService
  });
  const address = await hush.start();
  t.after(async () => {
    await hush.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { url: `http://127.0.0.1:${address.port}`, mailer };
}

const postJson = async (url, body, headers = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};

test('v15.14 HTTP: config, verify, generic forgot, reset revokes the old session', async (t) => {
  const { url, mailer } = await makeServer(t);

  const config = await (await fetch(`${url}/api/accounts/config`)).json();
  assert.equal(config.ok, true);
  assert.ok('emailConfigured' in config);
  assert.ok(!JSON.stringify(config).includes('re_'), 'no secrets in config');

  const registered = await postJson(`${url}/api/accounts/register`, {
    email: 'httpuser@example.com', password: PASSWORD, deviceId: 'device-alpha-001',
    fingerprint: FP_A, publicKey: PUB, deviceLabel: 'Alpha'
  });
  assert.equal(registered.status, 201);
  assert.equal(registered.data.account.emailVerified, false);
  const token1 = registered.data.token;

  const verifyMail = mailer.sent.find((m) => m.kind === 'verify');
  assert.ok(verifyMail, 'verification mail sent on register');
  const verifyRaw = tokenFrom(verifyMail.link, 'verifyToken');
  const verified = await postJson(`${url}/api/accounts/verify`, { token: verifyRaw });
  assert.equal(verified.status, 200);
  assert.equal(verified.data.account.emailVerified, true);
  const reuse = await postJson(`${url}/api/accounts/verify`, { token: verifyRaw });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.data.error, 'invalid-token');

  // Forgot for an unknown address: identical shape, no mail.
  const before = mailer.sent.length;
  const ghost = await postJson(`${url}/api/accounts/forgot`, { email: 'ghost@example.com' });
  assert.deepEqual(ghost.data, { ok: true });
  assert.equal(mailer.sent.length, before);
  const forgot = await postJson(`${url}/api/accounts/forgot`, { email: 'httpuser@example.com' });
  assert.deepEqual(forgot.data, { ok: true });
  const resetMail = mailer.sent.at(-1);
  assert.equal(resetMail.kind, 'reset');
  const resetRaw = tokenFrom(resetMail.link, 'resetToken');
  assert.ok(!JSON.stringify(forgot.data).includes(resetRaw), 'token never echoed by forgot');

  const badReset = await postJson(`${url}/api/accounts/reset`, { token: 'nope-nope-nope-nope', password: 'brand-new-password-9' });
  assert.equal(badReset.status, 400);
  const reset = await postJson(`${url}/api/accounts/reset`, { token: resetRaw, password: 'brand-new-password-9' });
  assert.equal(reset.status, 200);

  const meOld = await fetch(`${url}/api/accounts/me`, { headers: { Authorization: `Bearer ${token1}`, 'X-Hush-Device': 'device-alpha-001' } });
  assert.equal(meOld.status, 401, 'pre-reset session revoked');
  const login = await postJson(`${url}/api/accounts/login`, {
    email: 'httpuser@example.com', password: 'brand-new-password-9', deviceId: 'device-alpha-001'
  });
  assert.equal(login.status, 200);
  assert.equal(login.data.account.emailVerified, true);
});

/* ---------------- Client + wiring + migration ---------------- */

test('v15.14 client: forgot/resend/show-password/reset-mode wired in dialog, CSS layer present', async () => {
  const client = await read('public/js/accounts.js');
  assert.match(client, /\/api\/accounts\/forgot/, 'forgot endpoint called');
  assert.match(client, /\/api\/accounts\/resend-verification/, 'resend endpoint called');
  assert.match(client, /\/api\/accounts\/reset/, 'reset endpoint called');
  assert.match(client, /account-show-pass/, 'show/hide password toggle');
  assert.match(client, /Forgot password\?/, 'forgot action');
  assert.match(client, /resetToken/, 'reset link handling');
  assert.match(client, /replaceState/, 'token stripped from URL');
  assert.match(client, /enterResetMode/, 'reset mode');
  assert.ok(!/document\.dataset/.test(client.split(/\r?\n/).filter((l) => !l.trim().startsWith('//')).join('\n')), 'no document.dataset (v15.12.1 lesson)');

  const css = await read('public/css/mobile.css');
  assert.match(css, /v15\.14 layer/, 'css v15.14 layer header');
  assert.match(css, /\.account-pass-row/, 'pass row layout');
  assert.match(css, /\.account-reset-block/, 'reset block styles');
  assert.match(css, /\.account-extra-actions/, 'extra actions wrap');

  const app = await read('src/app.js');
  assert.match(app, /\/api\/accounts\/forgot/, 'forgot route');
  assert.match(app, /\/api\/accounts\/reset/, 'reset route');
  assert.match(app, /\/api\/accounts\/verify/, 'verify route');
  assert.match(app, /accountMailLimit/, 'mail rate limit');

  const migration = await read('supabase/migrations/20261215000000_hush_accounts_persistence.sql');
  assert.match(migration, /hush_account_profiles/, 'profiles table');
  assert.match(migration, /hush_account_email_tokens/, 'email tokens table');
  assert.match(migration, /enable row level security/, 'RLS enabled');

  const envExample = await read('.env.example');
  assert.match(envExample, /RESEND_API_KEY=/, 'env example documents the key');
});

/* ---------------- Version pins ---------------- */

test('v15.14 version pins: 15.23.0 everywhere, accounts 1.1.0 retained below responsive 1.3.0 under admin 1.0.0 on top of the libraries log', async () => {
  const pkg = await readJson('package.json');
  assert.equal(pkg.version, '15.23.0');
  const constants = await read('src/constants.js');
  assert.match(constants, /HUSH_VERSION = '15\.23\.0'/);
  const changelog = await readJson('public/changelog.json');
  assert.equal(changelog.version, '15.23.0');
  assert.match(changelog.entries[0].titleEn, /^v15\.23\.0:/, 'v15.14.1 entry on top');
  assert.match(changelog.entries[0].titleAr, /^v15\.23\.0:/, 'Arabic title matches');
  assert.ok(changelog.entries.some((e) => /^v15\.14:/.test(e.titleEn)), 'v15.14 entry retained below');
  assert.equal(changelog.entries[0].pointsEn.length, changelog.entries[0].pointsAr.length);
  assert.ok(changelog.entries.some((e) => /^v15\.13:/.test(e.titleEn)), 'v15.13 entry retained below');
  const libs = await readJson('public/libraries-changelog.json');
  assert.equal(libs.version, 'libraries-3.22.0');
  assert.equal(libs.entries[5].library, 'admin');
  assert.equal(libs.entries[5].version, '1.1.0');
  assert.equal(libs.entries[6].library, 'responsive');
  assert.equal(libs.entries[6].version, '1.4.0');
  assert.equal(libs.entries[8].library, 'responsive');
  assert.equal(libs.entries[8].version, '1.3.0');
  assert.ok(libs.entries.some((e) => e.library === 'accounts' && e.version === '1.1.0'), 'accounts 1.1.0 retained below');
  assert.equal(libs.entries[8].pointsEn.length, libs.entries[8].pointsAr.length);
  assert.ok(libs.entries.some((e) => e.library === 'responsive' && e.version === '1.2.0'), 'responsive 1.2.0 retained below');
  const cargo = await read('desktop/src-tauri/Cargo.toml');
  assert.match(cargo, /version = "15\.23\.0"/);
  const conf = await readJson('desktop/src-tauri/tauri.conf.json');
  assert.equal(conf.version, '15.23.0');
});
