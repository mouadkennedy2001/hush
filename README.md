# Hush

[![Tests](https://github.com/mouadkennedy2001/hush/actions/workflows/tests.yml/badge.svg)](https://github.com/mouadkennedy2001/hush/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js)](https://nodejs.org/)

Hush is a self-hosted chat application for text, voice, video, and screen sharing. The interface follows the design tokens in [`DESIGN.md`](./DESIGN.md). There are no accounts and no build step: open the page, choose a display name, and share the room link.

**Languages:** English · [العربية](./README.ar.md)

## Developer

Zerouki Ahmed Mouad (زروقي احمد معاذ)

- GitHub: <https://github.com/mouadkennedy2001>
- Instagram: <https://www.instagram.com/mouad_kennedy/>

## Features

- **Rooms (`/r/<code>`)** — short-code rooms with copyable invite links and saved message history.
- **Profiles** — display name and picture persist in IndexedDB (with a `localStorage` fallback) and appear across rooms and servers. Pictures are served by your Hush host.
- **Room end-to-end encryption** — browser-encrypted chat text and edits, with keys shared in invite-link fragments. Room attachments and history created before encryption are not encrypted.
- **Servers (`/s/<id>`)** — permanent workspaces with text and voice channels, invite codes, per-channel history, file uploads, owner controls, and a separate voice relay.
- **Server end-to-end encryption** — AES-256-GCM in the browser for messages, replies, edits, forwards, and files. See [Server end-to-end encryption](#server-end-to-end-encryption).
- **Voice, video, and screen sharing** — WebRTC media with mute, camera, speaking detection, and screen-share cycling. Media travels peer-to-peer, with TURN relay fallback; Socket.IO relays signaling only.
- **Files and images** — drag, pick, or paste any supported file (images, GIFs, text, PDFs, archives, and videos); images are compressed automatically, oversized videos are transcoded to the upload budget before upload, uploads show a live progress bar, and media opens in-page.
- **Text and HTML files** — `txt`, `md`, `csv`, `html`, `htm`, `json`, and `log` uploads are stored as inert plain text (never executed) and can be previewed in chat (escaped, not rendered) with a copy-link action.
- **Chat tools** — replies, edits, deletes, forwards, reactions, pinned messages, search, drafts, and mention highlighting.
- **GIFs, stickers, emojis, and soundboard** — Giphy search through a server-side proxy, 65 built-in stickers with a local sticker creator, a custom emoji set, and synthesized soundboard effects.
- **Moderation and limits** — host transfer, kick, disconnect, and ban; duplicate, burst, link, and emoji flood protection; per-IP socket and join caps.
- **Settings** — light/dark/auto themes, Arabic/English with RTL/LTR, text size, chat density, reduced motion, per-person volume, and notifications.
- **Server policies** — session tokens, ownership transfer, 10 servers per device (100 global), and a 512 MB per-server upload quota.
- **Optional Supabase storage** — server metadata and history in Postgres, and AES-256-GCM-encrypted files in a private Storage bucket.
- **Microphone processing** — a WebAudio chain documented in [`mic/README.md`](./mic/README.md).
- **Log and feedback board** — a bilingual changelog dialog and a server-backed board for bug reports and feature suggestions.
- **Slash commands** — a shared catalog in rooms and servers: `/help`, `/play`, `/me`, `/shrug`, `/roll`, `/flip`, `/8ball`, `/time`, `/ping`, `/stats`, `/who`, `/whois`, `/guard`, `/audit`, `/invite`, `/poll`, `/remind`, `/clear`, and `/version`. Commands travel over dedicated socket events, so they also work in E2EE chats; `/help` is bilingual. The composer autocompletes `/` commands, `/roll`/`/flip`/`/8ball` render animated dice/coin/magic-ball widgets, and `/play` synchronizes a YouTube link for everyone or publishes a replied-to uploaded file as the requester's camera with its audio.
- **More commands (v15.4)** — 22 new bilingual commands (42 total with `/requestkey` in v15.19): fun (`/joke`, `/quote`, `/calc` with a safe evaluator, `/afk`, `/mood`, `/now`), call controls (`/mic`, `/cam`, `/screen`, `/hand`, `/deafen`, `/focus`), appearance (`/night`, `/day`, `/large`, `/small`, `/lang`), and message tools (`/pin`, `/unpin` in rooms, `/search`, `/copy`, `/export`). Device/appearance commands run locally in the page, so they work in E2EE scopes too; a visual command menu (slash button or `/` in an empty composer) makes every command discoverable, and a first-visit tour teaches the basics.
- **Encryption key request (v15.19)** — `/requestkey` (aliases `/keyrequest`, `/getkey`) for members locked out of an encrypted room or server: the server relay forwards the request only to the room host (or an online key holder in a server), the host approves in a dialog, and the AES key travels over a WebRTC DataChannel between the two browsers — the server only relays SDP/ICE and never sees the key. It also works inside encrypted chats, where the command normally cannot reach the server.
- **Desktop app** — a feather-light [Tauri](https://tauri.app) shell in [`desktop/`](./desktop/README.md) (no Electron; the Windows executable is ~11 MB). `hush://r/<code>` room links and server invites open straight inside the app; see [Desktop app](#desktop-app).
- **Voice transport (SFU)** — an integrated mediasoup SFU carries voice/video/screen (one Router per scope, each track produced once) so groups of 6–7+ stay smooth; the WebRTC mesh remains an automatic fallback. Configure with `HUSH_SFU=off`, `HUSH_SFU_WORKERS`, and `HUSH_SFU_ANNOUNCED_IP`; regenerate the browser client bundle with `npm run build:sfu-client`.
- **Voice channel lifecycle** — temporary voice rooms are deleted as soon as the last member leaves; empty permanent voice channels are removed after 50 hours of inactivity (configurable) so servers do not accumulate dead channels.
- **Audit log** — joins, kicks, bans, channel/server deletions, upload disclosures, temporary rooms, and Hush Guard actions are kept in a bounded memory ring and appended to `<DATA_DIR>/audit.log`; owners can read `GET /api/servers/:id/audit`.
- **Skeleton loading (v15.18)** — token-based shimmer placeholders (`public/css/skeleton.css` + `public/js/skeleton.js`, reduced-motion aware) for room/server chat history, people/member lists, and the store catalog while data loads.
- **Web auto-update check (v15.18)** — the public `GET /api/version` probe reports the running release; the web client (`public/js/web-update.js`) compares it with the latest GitHub release and offers the release page when upstream is newer, and offers a one-click reload when a new service worker takes over. The desktop app keeps its native installer update flow (see [Desktop app](#desktop-app)).
- **Game artwork + live player counter (v15.20)** — "Playing now" presence gets Steam capsule art on the profile card and tiny game thumbnails in member/room chips and lines (known titles resolve instantly by app id; any other game is matched once via Steam's free store-search API and cached locally — no API key, graceful icon fallback). A live "● N playing now" counter comes from the same-origin `GET /api/steam/players` proxy and appears when the host sets a free `STEAM_API_KEY`; without a key the counter simply hides.
- **Rarity badges (v15.21)** — the Hush Store gains 20 official collectible badges across four rarity tiers (12 common at 60% · 4 coins, 5 rare at 25% · 10, 2 epic at 10% · 25, 1 legendary at 5% · 60). Buy once with Hush Coins and equip the badge next to your name (public profile, plus your own room/server entries). Every badge can be sold back to the store exactly once for half of what you actually paid (`POST /api/store/:deviceId/badge/sell`); a permanent sold-badge record (local state or the Supabase `hush_store_sold_badges` table, migration `20261216000000_hush_store_badges.sql`) then blocks ever buying that same badge again on that device. Badges are official-only — designers cannot publish them.
- **Deeper designer visuals (v15.22)** — the Hush Designer layers gain glow/wiggle animations, bubbles/confetti patterns, ridge/groove borders, and a handwritten name font (all server-validated, with previews in the store, on public profiles, in rooms/servers, and in the designer studio; reduced-motion aware). Name colors now render a true three-stop gradient (`color` → `color2` → `color3` → `secondary`) in the shine sweep everywhere, and a server contrast guard drops near-white name stops (relative luminance ≥ 0.97) so names never vanish on light surfaces — the designer warns live when you pick one.
- **Review &amp; hardening pass (v15.23)** — a full security/consistency review with verified fixes: the room-history purge is scoped to `<ROOMCODE>.json` files so it can never delete `accounts.json`/`hush-store.json`/`feedback.json` from the shared data dir; pinning is host-only; guest device-key registration can no longer overwrite an account device's key or resurrect a revoked device; the admin session secret is a per-process random (or `HUSH_ADMIN_SESSION_SECRET`) instead of being derived from the built-in key hash shipped in source, so admin tokens can't be forged from the code; Resend/Supabase Auth calls time out after 10s; corrupt local data files are quarantined (`.corrupt-<ts>`) instead of overwritten, the store save queue survives failed writes, recent money events are never pruned, and Supabase account sync deletes locally-removed rows instead of resurrecting them; `%2e%2e`-encoded traversal in attachment/sound URLs is rejected; server presence/typing/reaction/soundboard relays re-verify membership fresh; `/api/version` drops the Node fingerprint and `/api/health` no longer leaks the audit file path; catalog designer names resolve in parallel, changelogs are mtime-cached, oversized text uploads are sampled (64 KB) instead of fully buffered, and the Steam cache evicts expired entries. Client-side: `/play` sources are scheme-allowlisted (https/same-origin, `no-referrer`), admin site links only render http(s) hrefs, room passwords use `crypto.getRandomValues`, the E2EE peer cap is re-checked after async ICE setup, GIF results are generation-guarded, wake-lock/game polling are single-flight, Steam misses are negative-cached, preview/personal-sound blob URLs are revoked on replace/delete, the missing `server.e2eeBadge` label and duplicate `soundboard.delete` key are fixed, and the legacy `wow` sound maps to a real sound again.
- **Second review &amp; hardening pass (v15.24)** — follow-up verified fixes: the feedback-admin route no longer spreads the client body, so a forged `trusted:true` cannot bypass the token check (and `GET /api/feedback` is now rate-limited); `upsertDevice` refuses cross-account device rebinds and revoked-device resurrection, and guest device-key registration refuses fingerprints already owned by another device or account; both account stores serialize saves through a `_saveChain` (with a single reused local instance) so overlapping writes persist the latest state; server temp-room deletion, custom-sound deletion and the activity relay re-verify membership fresh, and an admin ban disconnects the banned device's live sockets; encoded traversal is rejected across the server icon/image/sound validators, stored attachments use per-type budgets so stored videos survive reload, `/remind` enforces a minimum duration, channel tombstones are capped, and upload quotas are invalidated on save. Client-side: GIF/sticker renders and the changelog/libraries dialogs are generation-guarded (preview blob URLs revoked on close), designer imports are sanitized (hex-only colors, vocabulary allowlists, numeric bounds), custom-sound thumbnails are scheme-checked with `no-referrer`, YouTube embeds are sandboxed with shape-validated ids, landing polls are single-flight with abort timeouts, dice room passwords fail closed without a CSPRNG (never `Math.random`), the room password moves to `sessionStorage` with a one-time legacy migration, the corrupt guard CSS blocks are removed, file `accept` lists are completed, and the desktop shell guards `navigate()` re-entry.
- **IndexedDB secret vault (v15.25)** — the account session token, the E2EE group keys and the device identity key no longer live in `localStorage`: they are stored in the `hush-secrets` IndexedDB database (`public/js/secret-vault.js`) behind a synchronous in-memory cache with serialized writes, so existing sync readers (`getAccountToken`, `loadServerKey`/`saveServerKey`) keep working. Legacy localStorage entries migrate on first use and are removed only after their IndexedDB write lands (never destroyed when IndexedDB is unavailable). The device P-256 private key is stored as a non-exportable `CryptoKey` object — verified by a read-back round-trip before the legacy JWK slot is dropped, with a vault-JWK fallback for engines that cannot structured-clone CryptoKeys — so key material can no longer be read back out as a JWK string. Login/register flush their writes, key rotation clears the vault's E2EE keys, and the room/server/landing flows await vault initialization before reading keys. The vault is same-origin script-readable (not an XSS boundary), the email/key-epoch display metadata stays in `localStorage`, and passwords are never stored.
- **Libraries kept current** — dependencies are rolled to their latest compatible releases every version (including the mediasoup SFU client, rebuilt into `public/js/vendor/mediasoup-client.js`); the in-app Libraries log documents each update, and `npm audit` is expected to stay at zero findings.

## Quick start

```powershell
cd hush
npm.cmd install
npm.cmd start
```

Then open <http://localhost:3000>.

> On Windows PowerShell, use `npm.cmd` if script execution is disabled.

### Other scripts

```powershell
npm.cmd run dev    # restart on file changes (Node --watch)
npm.cmd test       # unit + Socket.IO integration tests
npm.cmd run build:sfu-client  # rebuild the mediasoup browser bundle
```

## Desktop app

Hush ships a lightweight desktop shell built with [Tauri v2](https://tauri.app) in [`desktop/`](./desktop/README.md) — no Electron, no bundled Chromium (it uses the system WebView; the Windows executable is about 11 MB). The shell shows a small start page that checks your server is reachable, then opens the regular Hush web app inside the window.

- **Deep links** — opening `hush://r/<code>` or a server invite (`hush://s/<id>?invite=...`) launches Hush on the right room/server. Full `https://your-host/r/<code>` links work too; only the path is used, so a crafted link can never steer the app to another origin. Clicking a second link focuses the running window.
- **Which server?** — by default the shell auto-connects to the official Hush deployments — <https://hush-u0w6.onrender.com> first, then <https://hush-five-chi.vercel.app> — probing `/api/health` over real HTTP, so when one host is rate-limited (429) or still booting (503) the app automatically switches to the other one. A locally running server (`http://localhost:3000`) is tried last, and any custom address you type on the start page always wins. The hosted web app applies the same failover when a room or server link lands on a busy official host.
- **Build it yourself** — `npm --prefix desktop install` then `npm --prefix desktop run build` (needs Node.js and Rust; Windows also needs WebView2, preinstalled on Windows 11). Prebuilt installers are published to [GitHub Releases](https://github.com/mouadkennedy2001/hush/releases) (NSIS `.exe` and `.msi` for Windows; Linux/macOS installers are attached by CI on release tags).
- **Linux/Android later** — the same shell targets Linux and Android from one codebase; see [`desktop/README.md`](./desktop/README.md).

## Configuration

Environment variables (all optional):

The server loads `.env.local` first, then `.env`; already-exported environment
variables take precedence. Both local files are gitignored and are never sent
to the browser.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Chat history JSON files |
| `UPLOADS_DIR` | `./uploads` | Uploaded files |
| `HUSH_GUARD_MODE` | `off` unless a ClamAV host is configured; then `enforce` | Set to `enforce` to reject files when ClamAV detects a threat or cannot scan; `off` disables server AV scanning |
| `HUSH_GUARD_CLAMD_HOST` | `127.0.0.1` | Private host where the ClamAV `clamd` service listens; setting it enables enforcement by default |
| `HUSH_GUARD_CLAMD_PORT` | `3310` | ClamAV TCP port; do not expose it to the public internet |
| `HUSH_GUARD_TIMEOUT_MS` | `30000` | Maximum time allowed for one ClamAV scan |
| `HUSH_GUARD_MAX_SCAN_BYTES` | `125829120` (120 MiB) | Maximum byte count streamed to ClamAV |
| `HUSH_TRUST_PROXY` | `0` | Set to `1` only behind a known reverse proxy; otherwise `X-Forwarded-For` is spoofable |
| `HUSH_UPLOAD_TTL_DAYS` | `7` | How long unreferenced room/server upload files are kept before the orphan sweep deletes them |
| `HUSH_VOICE_CHANNEL_TTL_MS` | `180000000` (50 hours) | Idle time after which an empty permanent voice channel is deleted; temporary voice rooms are deleted as soon as they empty |
| `HUSH_VOICE_REAPER_INTERVAL_MS` | `300000` (5 minutes) | How often the voice-channel reaper runs; `0` disables it |
| `UPLOAD_QUOTA_BYTES` | `536870912` (512 MB) | Per-server upload storage budget |
| `STUN_URLS` | Google STUN list | Comma-separated STUN URLs |
| `TURN_URLS` | Open Relay static-auth URLs | Comma-separated TURN URLs |
| `TURN_SECRET` | `openrelayprojectsecret` | Shared secret for coturn REST credentials; set your own for a self-hosted TURN server |
| `TURN_TTL_SECONDS` | `3600` | TURN credential lifetime (60–86400 seconds) |
| `TURN_LABEL` | `hush` | Label embedded in generated TURN usernames |
| `TURN_USERNAME` | *(generated)* | Static TURN username; set together with `TURN_CREDENTIAL` to skip generated credentials |
| `TURN_CREDENTIAL` | *(generated)* | Static TURN password |
| `TURN_DISABLED` | `0` | Set to `1` to disable TURN and return STUN only |
| `GIPHY_API_KEY` | *(none — GIF search disabled, direct .gif links still work)* | Giphy API key, server-only. Set it as an env var or in the gitignored `.env` file (`cp .env.example .env`). It is never served to browsers. |
| `SUPABASE_URL` | *(none — local server storage)* | Supabase project URL. Set together with `SUPABASE_SECRET_KEY` to enable cloud server storage. |
| `SUPABASE_SECRET_KEY` | *(none — local server storage)* | Server-only Supabase secret key. Never put it in `public/` or browser code. |
| `SUPABASE_PUBLISHABLE_KEY` | *(unused by the server)* | Optional publishable key; Hush server operations use the secret key only. |
| `RESEND_API_KEY` | *(none — mail skipped)* | Resend API key for verification/reset email (`src/email.js`). Without it, mails are skipped gracefully and accounts still work. Never commit it. |
| `RESEND_FROM` | `Hush <onboarding@resend.dev>` | Sender shown on transactional mail. The default sandbox sender reaches only the Resend account owner's address; set a verified-domain sender (e.g. `Hush <noreply@mail.example.com>`) for real delivery. |
| `HUSH_PUBLIC_BASE_URL` | *(request host)* | Public origin embedded in verification/reset email links. |
| `HUSH_FILE_ENCRYPTION_KEY` | *(required when Supabase is enabled)* | Base64-encoded 32-byte AES-256-GCM key for server files. Back it up; without it encrypted files cannot be recovered. |
| `HUSH_FEEDBACK_CYCLE_DAYS` | `30` | Voting window for feature suggestions before review |
| `HUSH_FEEDBACK_GRACE_DAYS` | `2` | Grace period after review before unchecked suggestions are deleted |
| `HUSH_FEEDBACK_MAX_CHECKED` | `1` | How many top-voted open suggestions carry the ✓ |
| `HUSH_FEEDBACK_ADMIN_TOKEN` | *(none — admin routes disabled)* | Secret for `/api/feedback/admin`, sent as the `X-Feedback-Token` header. Actions: `fix-report`, `reopen-report`, `approve-suggestion`, `reopen-suggestion`, `delete-suggestion`, `run-maintenance`. |

Hush Guard Server scans profile images, room/server attachments, server icons,
and soundboard audio/covers before storage. Install and run ClamAV `clamd`
on the same host or a private network, configure its stream/file/scan limits
for at least 130 MB (for example `StreamMaxLength 130M`, `MaxFileSize 130M`,
`MaxScanSize 512M`, `TCPSocket 3310`, `TCPAddr 127.0.0.1`), then set `HUSH_GUARD_MODE=enforce` and
`HUSH_GUARD_CLAMD_HOST`. Enforcement rejects uploads if the scanner is
unavailable. The browser-side Hush Guard checks filenames, allowed types,
sizes, and attachment URLs; it cannot inspect other operating-system
processes and is not an antivirus engine. Encrypted E2EE attachments remain
opaque to the server, so they are logged as intentionally skipped.

### Supabase server storage

1. Apply `supabase/migrations/20260321000000_hush_server_storage.sql` in the Supabase SQL Editor (or with the Supabase CLI).
2. Set `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and `HUSH_FILE_ENCRYPTION_KEY` in the gitignored `.env.local` or `.env`. Generate the file key with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. Start Hush. On first startup, local server metadata is copied to Supabase if the cloud has no server state, local server files are encrypted and migrated, and channel histories are migrated as they are opened. Once cloud state exists it is authoritative.

### Supabase account storage + Resend email (v15.14)

1. Apply `supabase/migrations/20261215000000_hush_accounts_persistence.sql` in the Supabase SQL Editor. It creates the account/profile/session/device/email-token tables (and is safe to run even if the v15.12 migration was never applied).
2. With `SUPABASE_URL` + `SUPABASE_SECRET_KEY` set, Hush mirrors accounts, sessions, devices and pending verification/reset tokens into Postgres (`src/account-store.js`) — this is what keeps accounts alive on Render, whose filesystem is ephemeral. Until the migration is applied, Hush warns and keeps using the local `data/accounts.json` instead of failing to start.
3. Create a sending key at [resend.com](https://resend.com/api-keys) and set `RESEND_API_KEY` (locally in `.env.local`, on Render in the service's Environment tab). `RESEND_FROM` defaults to the sandbox sender `Hush <onboarding@resend.dev>`, which delivers only to the Resend account owner's address. For delivery to everyone, verify a domain you own in Resend (DNS records), set `RESEND_FROM=Hush <noreply@mail.<your-domain>>`, and — for Supabase-Auth mode's own confirmation/recovery mails — paste the same Resend SMTP settings into Supabase Dashboard → Authentication → SMTP. In Supabase mode with the secret key set, Hush's own reset links (via Resend) set the password through the Admin API and revoke every session.

Run `npm.cmd run check:supabase` to verify the environment, database tables, and private Storage bucket without printing credentials or changing cloud data. Run it before starting Hush; startup may migrate local server files to Supabase.

The Supabase secret key is used only by the Node server. Server metadata and chat history are stored in the database; server uploads are AES-256-GCM encrypted before entering a private Storage bucket. Unreferenced files are marked by a daily scan and deleted after 30 days. Keep the encryption key in a secure backup; rotating or losing it without re-encrypting existing files makes those files unreadable. Room data remains local. This setup expects one Hush server process; it does not provide cross-instance write coordination. Server chat can additionally be end-to-end encrypted by browsers (see below), in which case Supabase stores only ciphertext; the storage encryption is a separate server-side layer for data at rest.

Example:

```powershell
$env:PORT = "8080"
npm.cmd start
```

### Deploy on Vercel (services)

The repo ships a `vercel.json` in [Vercel Services](https://vercel.com/docs/services) mode: one public service, `app` (Express, root `.`, entrypoint `server.js`), with a catch-all rewrite to it. `server.js` is dual-mode: run directly it listens as before; imported by Vercel's Express runtime it default-exports a request handler instead (routing `/socket.io/*` to the HTTP server and everything else to the Express app). PING OP is **not** a separate service — it is a library imported in-process by `src/app.js` (its `ping:request` echo rides the app's own Socket.IO server), so there is no service binding to declare. Run `vercel dev` locally, or import the repo as a Vercel project.

Two runtime accommodations are automatic when Vercel sets `VERCEL=1`:

- The mediasoup SFU is disabled (`sfuEnabledFromEnv` returns false) because Vercel functions have no inbound UDP or long-lived worker processes; voice falls back to the WebRTC mesh.
- `DATA_DIR`/`UPLOADS_DIR` default to `$TMPDIR/hush-data` and `$TMPDIR/hush-uploads` (the deployment filesystem is read-only except `/tmp`). That storage is ephemeral — use Supabase server storage (above) for anything durable, and prefer a long-lived host for full-fidelity rooms/SFU.

## How it works

```
server.js
└── src/app.js          Express, Multer uploads, Socket.IO server, security headers
    ├── src/realtime.js room join/leave, chat, reactions, presence, WebRTC signaling
    ├── src/rooms.js    room codes, validation, chained JSON persistence
    ├── src/servers.js  permanent servers + channels (data/servers.json)
    └── src/constants.js limits and allow-lists
```

The frontend is plain ES modules with no bundler:

```
public/
├── index.html          landing page
├── room.html           room shell and SVG icon sprite
├── 404.html
├── css/                tokens, base, landing, and room styles
└── js/
    ├── landing.js
    ├── room.js         room state, chat, reactions, controls, search, tools
    ├── room/media.js   MediaMesh WebRTC mesh implementation
    ├── i18n.js         language detection, static DOM translation, t()
    ├── i18n/
    │   ├── ui.js       dynamic English → Arabic dictionary
    │   └── static-ar.js static English → Arabic map
    ├── lang-boot.js    applies the saved language before first paint
    └── static-page.js  language toggle and title for the 404 page
```

### WebRTC mesh

Each pair of participants opens two `RTCPeerConnection`s:

- `media` — microphone and camera
- `screen` — screen share

Both channels pre-create transceivers in `sendrecv` mode, so turning the mic, camera, or screen on later uses `replaceTrack()` without renegotiation. The joiner is always the initiator. Signaling is relayed by Socket.IO; media never passes through the server.

STUN servers are configured by default. TURN is enabled with short-lived credentials from the Open Relay static-auth endpoint (`staticauth.openrelay.metered.ca`), so peers behind strict or symmetric NATs can relay media through it. The public relay is best-effort and shared; for dependable production use, point `TURN_URLS` at your own coturn server with `TURN_SECRET`, or supply static `TURN_USERNAME`/`TURN_CREDENTIAL`. Relayed media stays encrypted between browsers; the TURN server only forwards packets. Set `TURN_DISABLED=1` to return STUN only.

## Privacy notes

- Media is encrypted in transit by WebRTC (DTLS-SRTP) and travels peer-to-peer, or through a TURN relay when a direct path is unavailable. The relay forwards encrypted packets and cannot read them.
- **Room chat (`/r/<code>`) encrypts new text messages and edits in the browser.** The server stores ciphertext and a public key fingerprint. Invite links carry the shared key in `#key=`; anyone with that link can read and forge messages. Room attachments and messages saved before encryption was enabled remain server-readable.
- Profile pictures are public to people who can access the Hush host; avoid uploading sensitive images.
- **Permanent servers (`/s/<id>`) can be end-to-end encrypted.** When a server has E2EE enabled, message text, replies, edits, forwards, attachment bytes, and attachment names/MIME types are encrypted in the browser with AES-256-GCM before they leave the device. The Hush server and Supabase store only ciphertext plus a public SHA-256 key fingerprint (`kid`); they never receive the key.
- **Server E2EE still exposes metadata.** The server can see server/channel/member names, author display names, message timing and ciphertext sizes, reactions, edits/deletes, and which device sent what. It cannot read message or file contents, but it can still delete or withhold data.
- **The server key is a shared group key.** Anyone with the key or the key-bearing invite link can read and forge messages. There is no forward secrecy, no post-compromise security, and no per-device identity signature. Keys live in `localStorage`, so XSS or device malware can steal them. Losing the key permanently locks encrypted history.
- There is no authentication. Anyone with a room link can join; anyone with a server invite and its key can read the server.
- Room history is capped at 200 messages per room and is purged after 7 days of file inactivity. Empty rooms are dropped after 30 minutes of inactivity.
- Uploaded files are served from `/uploads` with a restrictive content security policy.

Do not use this demo for sensitive conversations without adding authentication and a TURN server. Treat invite links containing `#key=` as secrets. Room and server keys are shared group keys without forward secrecy or recovery; the server still sees metadata, and standalone-room attachments are not end-to-end encrypted.

## Room end-to-end encryption

The first compatible browser to join a room enables encryption with a random
AES-256-GCM key. New chat text and edits are encrypted before they leave the
browser. The room server rejects plaintext sends and edits after encryption is
enabled, and persists only the ciphertext envelope for those texts.

- The key is stored in this browser's `localStorage` and included in copied
  invite links as `#key=...`. URL fragments are not sent in HTTP requests.
- The server can still see author names, message timing, ciphertext sizes,
  reactions, and room membership. It can delete or withhold stored data.
- Room files and their names are not encrypted by this feature. Messages saved
  before encryption was enabled remain plaintext; they cannot be encrypted
  retroactively by the server.
- Anyone with the key-bearing invite link can read and forge messages. Losing
  the key makes encrypted history unreadable. There is no key recovery,
  rotation, forward secrecy, or per-device signature.

## Server end-to-end encryption

Server E2EE is on by default for servers created through the web UI when
`crypto.subtle` is available, and can be enabled later by the owner from the
server settings panel. It applies to permanent servers (`/s/<id>`); standalone
rooms use the room encryption described above.

- Message envelopes are `{ v: 1, alg: 'A256GCM', kid, iv, ct }`.
- File bytes are uploaded as opaque `.bin` ciphertext. The original name, MIME
  type, and size are encrypted in a separate metadata envelope; the server
  sees only the ciphertext and its byte length.
- AES-GCM additional authenticated data binds each envelope to the server ID
  and a context (`text`, `file-meta`, or `file`), so ciphertext cannot be
  replayed into another server or context.
- `kid` is SHA-256 of the raw key, truncated to 16 bytes and hex-encoded.
  Browsers refuse a key whose fingerprint does not match the server's `kid`.
- Once E2EE is enabled the server rejects plaintext messages, edits, forwards
  of plaintext history, and unencrypted uploads with `encryption-required`.

Key distribution is hybrid because a single WebRTC Data Channel cannot serve
late joiners or offline history:

1. **Invite-link fragment** — `/s/<id>?invite=CODE#key=KEY`. URL fragments are
   not sent in HTTP requests; the browser stores the key and removes it from
   the address bar.
2. **Manual key code** — `hush-e2ee:1:<serverId>:<key>`.
3. **WebRTC Data Channel** — an online member who already holds the key sends
   it directly to the requester. Socket.IO relays only WebRTC signalling; the
   key never passes through the server.

Enable E2EE before sending sensitive history: messages sent before it was
enabled remain plaintext on the server and cannot be forwarded into an
encrypted server. There is no key-rotation or recovery flow yet; if the key is
lost, encrypted history cannot be recovered.

## Limits

- 12 participants per room
- 2,000 characters per message
- 8 MB per file (images, GIFs, text, PDFs, and archives such as ZIP/RAR/7Z/TAR/GZ)
- 100 MB per video (MP4, WebM, MOV, M4V, OGV); videos over that limit are compressed client-side (canvas + MediaRecorder) before upload when the browser supports it
- Unreferenced upload files (no message references them anymore) are deleted after the `HUSH_UPLOAD_TTL_DAYS` window (default 7 days); custom stickers that have not been sent for 30 days are removed from the device
- Room codes: 4–12 alphanumeric characters
- Display names: 32 characters

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `/` | Jump to chat search (inside an empty composer: open the command menu) |
| `Ctrl+K` / `Cmd+K` | Jump to chat search — works even while typing |
| `?` | Open the shortcuts dialog |
| `Ctrl+/` / `Cmd+/` | Open the shortcuts dialog — works even while typing |
| `Ctrl+Shift+M` / `Cmd+Shift+M` | Mute / unmute microphone — works even while typing (rooms and servers) |
| `Ctrl+Shift+V` / `Cmd+Shift+V` | Camera on / off — works even while typing (rooms and servers) |
| `Ctrl+Shift+S` / `Cmd+Shift+S` | Start / stop screen sharing — works even while typing (rooms and servers) |
| `Alt+1` / `Alt+2` | Switch to the Chat / People tab |
| `M` | Mute / unmute microphone |
| `V` | Camera on / off |
| `S` | Start / stop screen sharing |
| `H` | Raise / lower hand |
| `C` | Switch between Chat and People |
| `T` | Toggle dark / light theme |
| `F` | Toggle focus mode |
| `P` | Refresh ping |
| `B` | Open / close the soundboard |
| `D` | Deafen (mute all speakers for you) |
| `Esc` | Close menus, dialogs, and reaction popovers |

Single-letter shortcuts are ignored while you are typing in a field; the `Ctrl`/`Cmd` combinations above still work while typing.

## Tests

```powershell
npm.cmd test
```

The suite covers room helpers, message and reaction persistence, HTTP health and room endpoints, a two-client chat/reaction/presence flow, profile picture validation and propagation, the 12-person room cap, room E2EE (plaintext rejection and ciphertext-only history), server E2EE (envelope validation, AES-GCM round-trips, key-code/invite/storage formats, encrypted send/edit/reply/forward/file upload, plaintext rejection, owner enablement, and signalling relay), and the bilingual UI: dictionary completeness, placeholder parity, used-key coverage, static HTML coverage, early language boot, and the developer credit on every page.

Static checks also run with `node --check` on every browser module.

## Credits

- Emoji artwork: [Twemoji](https://github.com/jdecked/twemoji) (CC-BY 4.0). See [`public/emoji/ATTRIBUTION.md`](./public/emoji/ATTRIBUTION.md).
- Sticker artwork: [OpenMoji](https://openmoji.org/) ([CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)). See [`Sticker/README.md`](./Sticker/README.md).
