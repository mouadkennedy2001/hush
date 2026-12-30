/**
 * Cloudflare Worker edge proxy for Hush (Discord Activity + Cloudflare edge).
 *
 * Why an edge proxy instead of running Express inside a Worker?
 * Hush relies on Node-only subsystems (mediasoup native SFU, node:fs upload
 * storage, node:crypto scrypt key derivation). Those cannot run inside the
 * V8-isolate Workers runtime. This Worker therefore terminates edge traffic
 * (TLS, Discord iframe framing headers, caching-friendly routing) and proxies
 * HTTP + WebSocket upgrades to the origin Hush server.
 *
 * Configuration:
 * - `HUSH_ORIGIN_URL` in wrangler.toml [vars] or `npx wrangler secret put HUSH_ORIGIN_URL`.
 */
const DEFAULT_ORIGIN = 'https://hush-u0w6.onrender.com';

function isDiscordHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'discordsays.com' || host.endsWith('.discordsays.com');
}

function isDiscordActivityRequest(request, url) {
  if (isDiscordHost(url.hostname)) return true;
  if (request.headers.get('x-hush-discord-activity') === '1') return true;
  if (url.searchParams.get('discord') === '1' || url.searchParams.get('discordActivity') === 'true') return true;
  return false;
}

function relaxFramingHeaders(headers) {
  headers.delete('X-Frame-Options');
  const csp = headers.get('Content-Security-Policy');
  if (csp) {
    if (/frame-ancestors\s+[^;]+/i.test(csp)) {
      headers.set(
        'Content-Security-Policy',
        csp.replace(/frame-ancestors\s+[^;]+/i, 'frame-ancestors https://discord.com https://*.discord.com')
      );
    } else {
      headers.set('Content-Security-Policy', `${csp}; frame-ancestors https://discord.com https://*.discord.com`);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const rawOrigin = (env && env.HUSH_ORIGIN_URL) || DEFAULT_ORIGIN;

    let originUrl;
    try {
      originUrl = new URL(rawOrigin);
      if (originUrl.protocol !== 'https:' && originUrl.protocol !== 'http:') {
        return new Response('Invalid HUSH_ORIGIN_URL', { status: 500 });
      }
    } catch {
      return new Response('Invalid HUSH_ORIGIN_URL', { status: 500 });
    }

    const base = originUrl.origin;
    const target = `${base}${url.pathname}${url.search}`;
    const headers = new Headers(request.headers);
    headers.set('X-Forwarded-Host', url.host);
    headers.set('X-Forwarded-Proto', url.protocol.replace(':', ''));
    if (isDiscordActivityRequest(request, url)) {
      headers.set('x-hush-discord-activity', '1');
    }
    headers.delete('Connection');

    const init = {
      method: request.method,
      headers,
      redirect: 'manual'
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body;
      init.duplex = 'half';
    }

    let response;
    try {
      response = await fetch(target, init);
    } catch {
      return new Response(JSON.stringify({ ok: false, error: 'origin-unreachable' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }

    // WebSocket upgrades (status 101) must pass through untouched.
    if (response.status === 101) {
      return response;
    }

    const outHeaders = new Headers(response.headers);
    if (isDiscordActivityRequest(request, url)) {
      relaxFramingHeaders(outHeaders);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders
    });
  }
};
