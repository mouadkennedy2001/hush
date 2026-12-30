# Cloudflare deployment (Discord Activity + edge proxy)

This setup runs a Cloudflare Worker in front of an existing Hush Node origin
(Render / Vercel / VPS). Express + mediasoup + `node:crypto` cannot run inside a
Workers isolate, so the Worker proxies HTTP and WebSocket traffic and applies
Discord iframe framing headers for Activity traffic.

## 1. Deploy the Worker

```bash
npm install
npx wrangler login
npx wrangler deploy
```

Set your origin URL in `wrangler.toml` (`[vars].HUSH_ORIGIN_URL`) or override it
locally with `.dev.vars` (gitignored) and in production via environment variables.

## 2. Discord Developer Portal

1. Open <https://discord.com/developers/applications> -> your app -> **OAuth2**.
   Copy the **Application ID** (`DISCORD_CLIENT_ID`) and **Client Secret**
   (`DISCORD_CLIENT_SECRET`).
2. In your Hush origin environment, set:
   - `DISCORD_CLIENT_ID=<application id>`
   - `DISCORD_CLIENT_SECRET=<client secret>` (server-side only, never public/)
3. In Discord Developer Portal -> **Activities -> URL Mappings**, add a mapping:
   - Prefix: `/`
   - Target: your Worker domain, e.g. `hush-discord-activity.<account>.workers.dev`
4. Under **Activities -> Settings**, enable Activities and set the Activity entry point.
5. Rebuild the Discord SDK browser bundle after SDK upgrades (already committed
   under `public/js/vendor/discord-embedded-app-sdk.js`):

```bash
npm run build:discord-client
```

When a user launches the Activity inside Discord:
- `public/js/discord-activity.js` loads the self-hosted SDK bundle lazily.
- OAuth `code` is exchanged server-side at `POST /api/discord/activity/token`.
- `POST /api/discord/room` maps the Discord `channelId`/`instanceId` to a
  deterministic Hush room so all Activity users in the channel land together.
