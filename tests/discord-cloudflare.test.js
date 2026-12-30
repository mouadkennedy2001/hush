import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHushServer } from '../src/app.js';
import worker from '../deploy/cloudflare/worker.js';

// discord-activity.js is a classic browser IIFE that exposes window/globalThis.HushDiscordActivity.
await import('../public/js/discord-activity.js');
const discordClient = globalThis.HushDiscordActivity;

async function withTempServer(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hush-discord-test-'));
  const hush = await createHushServer({
    dataDir: path.join(dir, 'data'),
    uploadsDir: path.join(dir, 'uploads'),
    serverStore: null,
    roomStore: null,
    hushStore: { init: async () => {} },
    log: { warn() {}, error() {}, info() {} },
    ...options
  });
  const address = await hush.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await hush.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return { hush, base };
}

test('Discord config endpoint stays disabled and framing stays locked without DISCORD_CLIENT_ID', async (t) => {
  const savedId = process.env.DISCORD_CLIENT_ID;
  const savedSecret = process.env.DISCORD_CLIENT_SECRET;
  delete process.env.DISCORD_CLIENT_ID;
  delete process.env.DISCORD_CLIENT_SECRET;
  t.after(() => {
    if (savedId === undefined) delete process.env.DISCORD_CLIENT_ID;
    else process.env.DISCORD_CLIENT_ID = savedId;
    if (savedSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET;
    else process.env.DISCORD_CLIENT_SECRET = savedSecret;
  });

  const { base } = await withTempServer(t);
  const cfg = await fetch(`${base}/api/discord/config`);
  assert.equal(cfg.status, 200);
  assert.equal(cfg.headers.get('x-frame-options'), 'DENY');
  assert.match(cfg.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const body = await cfg.json();
  assert.deepEqual(body, { ok: true, enabled: false, clientId: null });

  const tokenRes = await fetch(`${base}/api/discord/activity/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'abc123' })
  });
  assert.equal(tokenRes.status, 503);

  const roomRes = await fetch(`${base}/api/discord/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: '123456' })
  });
  assert.equal(roomRes.status, 503);
});

test('Discord Activity config enables Discord iframe framing without leaking secrets or relaxing script-src', async (t) => {
  const savedId = process.env.DISCORD_CLIENT_ID;
  const savedSecret = process.env.DISCORD_CLIENT_SECRET;
  process.env.DISCORD_CLIENT_ID = '123456789012345678';
  process.env.DISCORD_CLIENT_SECRET = 'super-secret-discord-client-secret';
  t.after(() => {
    if (savedId === undefined) delete process.env.DISCORD_CLIENT_ID;
    else process.env.DISCORD_CLIENT_ID = savedId;
    if (savedSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET;
    else process.env.DISCORD_CLIENT_SECRET = savedSecret;
  });

  const { base } = await withTempServer(t);
  const cfg = await fetch(`${base}/api/discord/config`);
  assert.equal(cfg.status, 200);
  assert.equal(cfg.headers.get('x-frame-options'), null);
  const csp = cfg.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors https:\/\/discord\.com https:\/\/\*\.discord\.com/);
  assert.match(csp, /script-src 'self'(?! \*)/);
  assert.match(csp, /https:\/\/discord\.com https:\/\/\*\.discord\.com/);
  const text = JSON.stringify(await cfg.json());
  assert.match(text, /123456789012345678/);
  assert.equal(text.includes('super-secret-discord-client-secret'), false);
});

test('Discord token exchange validates input and exchanges code server-side only', async (t) => {
  const savedId = process.env.DISCORD_CLIENT_ID;
  const savedSecret = process.env.DISCORD_CLIENT_SECRET;
  process.env.DISCORD_CLIENT_ID = '123456789012345678';
  process.env.DISCORD_CLIENT_SECRET = 'secret-for-token-test';
  t.after(() => {
    if (savedId === undefined) delete process.env.DISCORD_CLIENT_ID;
    else process.env.DISCORD_CLIENT_ID = savedId;
    if (savedSecret === undefined) delete process.env.DISCORD_CLIENT_SECRET;
    else process.env.DISCORD_CLIENT_SECRET = savedSecret;
  });

  const { base } = await withTempServer(t);
  const badCode = await fetch(`${base}/api/discord/activity/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'bad code with spaces!!!' })
  });
  assert.equal(badCode.status, 400);

  const originalFetch = globalThis.fetch;
  let upstreamCall = null;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url === 'https://discord.com/api/oauth2/token') {
      upstreamCall = { url, init, body: String(init.body) };
      return new Response(JSON.stringify({
        access_token: 'discord-access-token-123',
        refresh_token: 'should-never-reach-client',
        token_type: 'Bearer'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const tokenRes = await fetch(`${base}/api/discord/activity/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'validOAuthCode_123' })
  });
  assert.equal(tokenRes.status, 200);
  const body = await tokenRes.json();
  assert.deepEqual(body, { ok: true, access_token: 'discord-access-token-123' });
  assert.ok(upstreamCall, 'expected upstream token call');
  assert.equal(upstreamCall.init.method, 'POST');
  assert.match(upstreamCall.body, /client_secret=secret-for-token-test/);
  assert.match(upstreamCall.body, /grant_type=authorization_code/);
  assert.match(upstreamCall.body, /code=validOAuthCode_123/);
});

test('Discord room mapping creates one deterministic room per Discord channel and rejects bad context', async (t) => {
  const savedId = process.env.DISCORD_CLIENT_ID;
  process.env.DISCORD_CLIENT_ID = '123456789012345678';
  t.after(() => {
    if (savedId === undefined) delete process.env.DISCORD_CLIENT_ID;
    else process.env.DISCORD_CLIENT_ID = savedId;
  });

  const { base } = await withTempServer(t);
  const bad = await fetch(`${base}/api/discord/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: '../escape' })
  });
  assert.equal(bad.status, 400);

  const empty = await fetch(`${base}/api/discord/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  });
  assert.equal(empty.status, 400);

  const call = async (channelId) => fetch(`${base}/api/discord/room`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId })
  }).then((r) => r.json());

  const first = await call('112233445566778899');
  const second = await call('112233445566778899');
  const other = await call('998877665544332211');
  assert.equal(first.ok, true);
  assert.match(first.code, /^[A-Z0-9]{6}$/);
  assert.equal(first.code, second.code);
  assert.notEqual(first.code, other.code);
  assert.equal(first.url, `/r/${first.code}?discord=1`);
});

test('Discord client bootstrap helpers detect Discord contexts and derive matching room codes', async () => {
  assert.equal(discordClient.isDiscordActivityContext({ hostname: '12345.discordsays.com', search: '' }), true);
  assert.equal(discordClient.isDiscordActivityContext({ hostname: 'localhost', search: '?discord=1' }), true);
  assert.equal(discordClient.isDiscordActivityContext({ hostname: 'localhost', search: '?frame_id=abc&instance_id=def' }), true);
  assert.equal(discordClient.isDiscordActivityContext({ hostname: 'localhost', search: '?discord=1&foo=bar' }), true);
  assert.equal(discordClient.isDiscordActivityContext({ hostname: 'hush.example.com', search: '' }), false);
  assert.equal(discordClient.isDiscordActivityContext({ hostname: 'evildiscordsays.com.evil.test', search: '' }), false);

  const c1 = await discordClient.discordRoomCode('channel-123');
  const c2 = await discordClient.discordRoomCode('channel-123');
  const c3 = await discordClient.discordRoomCode('channel-999');
  assert.match(c1, /^[A-Z2-9]{6}$/);
  assert.equal(c1, c2);
  assert.notEqual(c1, c3);
});

test('Discord SDK vendor bundle and page script tags are shipped for CSP self hosting', async () => {
  const vendorPath = path.join(process.cwd(), 'public/js/vendor/discord-embedded-app-sdk.js');
  const info = await stat(vendorPath);
  assert.ok(info.size > 50_000);
  const vendor = await readFile(vendorPath, 'utf8');
  assert.ok(vendor.includes('DiscordEmbeddedAppSDK'));

  for (const page of ['public/index.html', 'public/room.html']) {
    const html = await readFile(path.join(process.cwd(), page), 'utf8');
    assert.ok(html.includes('/js/discord-activity.js'), `${page} should load discord-activity.js`);
  }
  const clientSource = await readFile(path.join(process.cwd(), 'public/js/discord-activity.js'), 'utf8');
  assert.equal(clientSource.includes('eval('), false);
  assert.equal(clientSource.includes('new Function'), false);
});

test('Cloudflare Worker proxies traffic, preserves WebSockets and applies Discord framing only for Activity traffic', async (t) => {
  const wrangler = await readFile(path.join(process.cwd(), 'wrangler.toml'), 'utf8');
  assert.match(wrangler, /main\s*=\s*"deploy\/cloudflare\/worker\.js"/);
  assert.match(wrangler, /HUSH_ORIGIN_URL/);

  const originalFetch = globalThis.fetch;
  const calls = [];
  let nextResponse = new Response('origin ok', {
    status: 200,
    headers: {
      'Content-Type': 'text/html',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'"
    }
  });
  let throwNext = false;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    if (throwNext) throw new Error('connect refused');
    return nextResponse;
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const env = { HUSH_ORIGIN_URL: 'https://origin-hush.example.com' };

  // Normal browser traffic: anti-clickjacking headers untouched.
  const normal = await worker.fetch(new Request('https://hush.workers.dev/r/ABC123?x=1', {
    headers: { 'X-Forwarded-For': '1.2.3.4' }
  }), env);
  assert.equal(normal.status, 200);
  assert.equal(calls[0].url, 'https://origin-hush.example.com/r/ABC123?x=1');
  assert.equal(calls[0].init.headers.get('X-Forwarded-Host'), 'hush.workers.dev');
  assert.equal(calls[0].init.headers.get('X-Forwarded-Proto'), 'https');
  assert.equal(normal.headers.get('X-Frame-Options'), 'DENY');
  assert.match(normal.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);

  // Discord Activity traffic: framing headers relaxed so Discord can embed.
  const discord = await worker.fetch(new Request('https://hush.workers.dev/?discord=1'), env);
  assert.equal(discord.headers.get('X-Frame-Options'), null);
  assert.match(discord.headers.get('Content-Security-Policy'), /frame-ancestors https:\/\/discord\.com https:\/\/\*\.discord\.com/);

  const discordHost = await worker.fetch(new Request('https://app123.discordsays.com/'), env);
  assert.equal(discordHost.headers.get('X-Frame-Options'), null);

  // WebSocket upgrade (101) passes through unchanged.
  const upgradeResponse = { status: 101, webSocket: 'mock-socket' };
  nextResponse = upgradeResponse;
  const upgraded = await worker.fetch(new Request('https://hush.workers.dev/socket.io/?transport=websocket', {
    headers: { Upgrade: 'websocket' }
  }), env);
  assert.equal(upgraded, upgradeResponse);
  nextResponse = new Response('origin ok', {
    status: 200,
    headers: {
      'Content-Type': 'text/html',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'"
    }
  });

  // Origin errors -> clean 502.
  throwNext = true;
  const fail = await worker.fetch(new Request('https://hush.workers.dev/api/health'), env);
  assert.equal(fail.status, 502);
  const failJson = await fail.json();
  assert.equal(failJson.error, 'origin-unreachable');

  // Invalid origin protocol is rejected before fetch.
  throwNext = false;
  const badOrigin = await worker.fetch(new Request('https://hush.workers.dev/'), { HUSH_ORIGIN_URL: 'file:///etc/passwd' });
  assert.equal(badOrigin.status, 500);
});

test('multi-instance dependencies are declared in package.json', async () => {
  const pkg = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies['@discord/embedded-app-sdk']);
  assert.ok(pkg.dependencies['@socket.io/redis-adapter']);
  assert.ok(pkg.dependencies.ioredis);
  assert.ok(pkg.devDependencies.wrangler);
  assert.ok(pkg.scripts['build:discord-client']);
});
