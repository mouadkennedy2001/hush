# Hush

Quiet rooms for text, voice, video, and screen sharing — styled with the Signal-inspired design system in [`DESIGN.md`](./DESIGN.md). Developed by **Void Studio**.

No accounts, no build step. Open the page, pick a name, and share the room link.

## Void Studio

**Void Studio** is a software development team focused on creating secure, privacy-first communication tools. We believe in:

- **Privacy by Design**: Minimal data collection, no persistent accounts
- **Open Source**: All code is freely available and community-driven
- **Simplicity**: Clean interfaces that just work
- **Accessibility**: Everything works everywhere, for everyone

### Void Studio Mission

Create the most private, secure, and user-friendly communication platform that doesn't compromise on privacy or features.

## Core Developer

**Zerouki Ahmed Mouad** (زروقي احمد معاذ) - Lead Developer & Founder

- GitHub: <https://github.com/mouadkennedy2001>
- Instagram: <https://www.instagram.com/mouad_kennedy/>
- Full-stack Programmer, Security Expert, UI/UX Designer

## Void Studio Edition Features

Void Studio has enhanced Hush with additional features and improvements:

- **Enhanced Design System**: Applied Signal-inspired design patterns with Void Studio refinements
- **Void Studio Branding**: Complete Void Studio identity throughout the application
- **Configuration Documentation**: Comprehensive server configuration in `error/server-config.json`
- **Documentation Hub**: Centralized documentation in `error/README.md`

## Core Features

- **Giphy search (v12) + GIF links** — the emoji picker GIF tab searches Giphy (search / Trending / Random) through the server proxy `/api/gif/*`; the API key lives **only** on the server (`GIPHY_API_KEY` env or gitignored `.env`, see `.env.example`) and never reaches browser code. Any direct https `.gif` link (Tenor / anywhere) still renders inline, with a clickable fallback if it fails to load. Fixed: CSP blocked all https images, so pasted GIFs showed a tiny broken icon (the `error/` screenshot). In v12.1 there are also **dedicated GIF + sticker buttons beside the chat box** (separate menus, rooms + servers), GIFs render up to 340px and stickers up to 128px alone / 56px inline, sticker filter tabs are translated (Arabic in Arabic, English in English), the join-gate **display-name box** has a user icon + 0/32 counter + hint (52px, glowing focus), and the **Log** has search + kind filters (All / Updates / Fixes / Security / Features) with cards that wrap without clipping in Arabic RTL.
- **65 unique stickers + custom sticker creator (v12)** — all 65 built-in stickers are now unique drawings with unique names (the old set repeated only 5 shapes in different colors; IDs are stable so old `:sticker-XX:` messages still render; regenerate with `node Sticker/generate.mjs`). **Create sticker**: pick PNG/JPG/GIF/WebP/AVIF (2 MB, SVG blocked) — it stays on this device in **IndexedDB** (localStorage fallback for small images, 30 stickers / 12 MB caps) until you press Send, then its Blob is uploaded from IndexedDB via the existing upload flow and sent as an image.
- **Emojis: Twemoji pack (v12.2)** — all 60 site emojis (`public/emoji/`) are the Twemoji pack (jdecked fork, CC-BY 4.0), built by `new emoji/emoji_forge.py` (`--source twemoji`) into `new emoji/hush_emoji_pro/` and copied into `public/emoji/` (SVG + PNG + preview + manifest + ids). Attribution: [`public/emoji/ATTRIBUTION.md`](./public/emoji/ATTRIBUTION.md) + visible credits on the landing footer and join gates. In v12.3 the emoji assets carry a cache-busting version (`?v=twemoji-1`, bump `EMOJI_ASSET_VERSION` in `public/js/emoji.js` on the next pack change) so a new pack shows immediately instead of being hidden by the browser's immutable cache, and the emojis render larger (picker 38px, inline 28px, emoji-only 48px).
- **Log (سجل) — bilingual** — a **Log** button (`Log` in English / `السجل` in Arabic) on the landing page and in the room opens a changelog dialog (`/api/changelog` ← `public/changelog.json`) with bilingual entries (`titleEn/titleAr`, `pointsEn/pointsAr`), newest first, plus a "new" dot until you open it. The dialog re-renders live when you switch language.
- **Feedback board (v15) — bug reports + feature voting** — two separate buttons on the landing page, in rooms and on servers: **Report a bug** (describe the error, optionally paste console output/code) and **Suggest a feature** (share an idea and vote). The board is **server-backed** (`data/feedback.json` ← `GET/POST /api/feedback*`), so every visitor sees the same posts and votes. Each device gets one vote per suggestion (click again to remove), and the most-voted open suggestion carries a ✓. Suggestions collect votes for **30 days**, are then reviewed (checked/most-voted ones are approved and stay), and the rest get a **2-day grace period** before deletion. Bug reports stay until the maintainer marks them fixed. Admin actions require `HUSH_FEEDBACK_ADMIN_TOKEN`; without it the admin route stays disabled.
- **Admin / host, kick, ban, disconnect** — the first person in a room is the host (Admin). Right-click (mouse right button) any person in the People list or any video tile to open an admin menu: **Kick**, **Disconnect**, **Ban** (device + IP, default 60 min, persisted per room), **Make host**. Host transfer is automatic when the host leaves. Kicked/banned users see why and are disconnected immediately.
- **Anti multi-account (same device)** — each browser has a device id (`hush:device`). One device = one account per room: opening a second tab from the same device replaces the old session instead of flooding the room with clones. Bans match on hashed device + IP.
- **Anti-spam algorithms** — duplicate message detection (same text within 15s), burst limit (8 msgs / 10s), min interval (700ms), link flood (>3 links), emoji flood (>10), repeated-char flood, caps shouting — repeated spam gets a strike and a 30s mute penalty box. Bidi/zero-width tricks are stripped.
- **Better ping (v2)** — monotonic clock (`performance.now`), median filter, EWMA smoothing (α=0.3), outlier rejection (>3× median), adaptive polling (5s when good → 1.5s when offline), plus median display in the Connection card. Server: Socket.IO `pingInterval 8s / pingTimeout 12s`, WebSocket-first, smaller buffer.
- **Sounds (10)** — `public/sounds/` ships `message, mention, join, leave, error, kick, ban, success, click, blip` (WAV). Played via `public/js/sounds.js` with WebAudio fallback, volume slider + test button, saved in `hush:sounds` / `hush:sound-volume`. Joins/leaves/kicks/bans/mentions all have sounds.
- **Two SEPARATE systems — Rooms and Servers**
  - **Rooms (standalone)** — `/r/<code>`: quick rooms with a short code (open a room, join with a code). Nothing server-related appears here.
  - **Servers (permanent)** — `/s/<id>`: a completely separate system with its own page (`server.html`), chat storage, uploads (local by default; private encrypted Supabase Storage when configured) and its own voice relay. Channels carry **no room codes**.
    - **Invite link to join** — every server has a permanent 6-char invite code. Copy the invite link (`/s/<id>?invite=CODE`) or paste the code into "Join with an invite code" on the landing page. Non-members without the code are rejected (403); the owner can regenerate it.
    - **Channels** — text + voice groups, add a channel (any member), delete a channel / delete the server (owner), leave the server, members list with owner badge, member count.
    - **Server chat** — saved per channel and permanent (survives restarts), edit/delete your own messages, emoji shortcodes, attach files, **paste images (Ctrl+V)**, in-page image lightbox (no new tab, call keeps running), soundboard relayed to the whole server.
    - **Text + file end-to-end encryption (E2EE)** — servers created in the web UI are encrypted by default when WebCrypto is available; an owner can enable it later from server settings. Text, replies, edits, forwards, and files are AES-256-GCM encrypted in the browser, so the Node server and Supabase only ever store ciphertext plus a public key fingerprint. The per-server group key is shared through an invite-link fragment (`/s/<id>#key=...`, never sent to the server), a manual key code, or a WebRTC Data Channel between online members. See [Server end-to-end encryption](#server-end-to-end-encryption).
    - **Server voice** — voice channels with mic/camera via WebRTC (MediaMesh), speaking tiles, presence.
- **Improved icons (no overlap)** — fixed-size `flex:none` icons, `minmax()` grids for the soundboard/emoji/reaction pickers, and cleaned-up emoji SVGs (`starstruck`, `flower`, `robot`, `alien`).
- **Images stay in the page (no new tab)** — clicking an image in chat opens an in-page lightbox with a close (exit) button, `Esc` and backdrop close, so viewing a photo never opens a new browser tab and never interrupts the voice/video call. Non-image files download directly.
- **Paste images (Ctrl+V)** — an image in your clipboard (including a screenshot) auto-uploads into the chat. Plain-text paste is untouched.
- **Custom site emojis (`public/emoji/`) — 60 total, the ONLY emojis on the site** — hand-made SVGs only for Hush (soundboard: `airhorn…tada` + `laser, siren, drumroll, yay`; faces: `smile, laugh, love, cool, think, sad, angry, party, sleep, mindblown, hush, wink, surprised, cry, kiss, dizzy, starstruck`; characters: `robot, ghost, alien`; hands: `wave, ok, thumbsup, thumbsdown, pray, strong, applause`; objects: `hundred, sparkles, glowstar, idea, book, coffee, pizza, ball, game, rocket, heart, fire, star, check, cross, eyes, music, flower`), loaded via `public/js/emoji.js`. Soundboard, chat picker, message reactions, floating reactions, and the landing page all show these images — **zero Unicode/global emojis** (a test scans every file under `public/`). In chat, emojis are shortcodes (`:laugh:`) rendered as images, including in search highlights; reactions store/reject by custom id (`thumbsup…check`), and the legacy `custom:<id>` floating form is normalized server-side. Richer look: soft drop-shadow, pop-in animation and hover motion.
- **Soundboard (16)** — a toolbar button (or `B`) opens a board of synthesized sounds (airhorn, rimshot, applause, sad trombone, boing, ding, pop, fart, meow, wow, crickets, ta-da, laser, siren, drumroll, yay) built with WebAudio oscillators + noise — no audio files, works offline. Each button shows its custom Hush emoji. Playing one relays it to the whole room (`soundboard:play`, server-validated + rate-limited). Volume slider saved in `hush:soundboard-volume`.
- **Custom room soundboard** — upload your own audio clip for the room (mp3/wav/ogg/m4a/webm, 2 MB max, 12 per room) with a name + custom emoji picker; it plays for everyone in that room only. Stored in `uploads/<code>/board/` + room metadata, synced via `soundboard:added`, deletable by its uploader or the host (`soundboard:deleteCustom`), clearable by the host (`soundboard:clearCustom`). **Deleted completely when the last person leaves the room** (files + metadata — `RoomManager.purgeCustomSounds` on last `leave()`, plus idle-cleanup/history-purge backstops), so a rejoining session starts with an empty custom board.
- **Per-person volume (right-click)** — right-click any person or video tile (anyone, not just the host) to open a volume menu: slider 0–200%, quick buttons (0/50/100/150/200%), mute, and reset. Above 100% uses a WebAudio `GainNode` per peer (an `<audio>` element caps at 100%). Adjusted volumes show as a badge on the tile/People row and persist per room + per person (`hush:volumes:<room>`) across reconnects. Hosts get their admin actions under the volume section.
- **Deafen (`D`)** — mute all remote audio for you only; nobody else is affected.
- **Ping (v4) + lower latency** — 2 probes/round (was 3 — less self-contention), best-of-2, min of last 4 rounds, 3s refresh when good, 1.5s timeout, paused while hidden, chart drawn only when visible. Server: `TCP_NODELAY` on every socket (removes Nagle's 40ms stall), Socket.IO heartbeat 5s/8s, JS/CSS served with ETag revalidation (304) and sounds immutable-cached, so reloads and joins fetch less.
- **Performance fixes** — WebRTC `disconnected` (transient) no longer tears the call down, only `failed` does; speaking-detection analysers are built once per stream, not per packet; presence bursts batch into one `requestAnimationFrame` render; notification sounds reuse one decoded `<audio>` per sound; global IP-ban/join counters are per-server and swept (no cross-instance leaks); client IP honors `X-Forwarded-For`; shortcuts are suppressed while any dialog is open; chat messages use `content-visibility`.
- **Stronger protection** — per-IP socket cap (20) and join cap (60/min), global HTTP rate limit, same-origin guard for API writes, double-extension upload block (`photo.jpg.exe`), CSP `object-src 'none'`, `Cross-Origin-Opener-Policy`, stricter `Permissions-Policy`.
- **Arabic and English** — full RTL/LTR support, Arabic typography, a language toggle on every page, and a saved language preference (`?lang=ar` / `?lang=en` also work).
- **Light, dark, and automatic themes** — the theme toggles between light → dark → auto (follows the OS and reacts to OS changes live), saved per browser (`hush:theme`). `?theme=dark` / `?theme=light` / `?theme=auto` also work. Press `T` in a room.
- **Pinned messages** — pin any message to the top of chat (pin icon on hover), jump to it from the pinned bar, unpin it, and it persists across reloads and syncs to everyone.
- **Emoji picker** — insert emojis into the composer from the smile button (32 emojis, inserted at the cursor).
- **FAQ section** — common questions (accounts, privacy, ping, theme) on the landing page.
- **Join gate never hangs** — the volume `MutationObserver` is scoped to the remote-audio container (it previously watched the whole body and retriggered itself, freezing the page before the name form could be used); storage access at boot is guarded, fonts load non-blocking, and a `<noscript>` fallback explains the JS requirement.
- **Live ping counter** — shows round-trip latency to the server (Socket.IO echo in a room, HTTP `GET /api/ping` elsewhere), with quality (excellent / fair / poor), average, jitter, and a sparkline chart in the room's Connection card. Press `P` to refresh.
- **Improved dark design** — deep-navy surfaces, visible hairline borders with an accent glow, dark scrollbars, layered blue ambience gradients, tabular mono numerals for codes/ping/timers, and balanced typography. Light/dark surfaces share semantic tokens (`--color-border`, `--color-surface`, `--glow-accent`…).
- **Display settings** — text size (small / normal / large), chat density (comfortable / compact), motion on/off, speaker volume, and mention notifications (browser Notification API), all saved in `hush:settings`.
- **Focus mode** — hide the sidebar for a wider stage (`F`, or the focus button in the stage header / People panel).
- **Session timer** — shows how long you have been in the room, next to the ping badge.
- **Edit and delete your messages** — inline editing with `Enter` to save / `Esc` to cancel, plus delete with confirmation; both sync to everyone and persist (`edited` label shown).
- **Draft persistence** — an unsent message is saved per room and restored when you return.
- **Live landing stats** — the home page shows rooms online now and server uptime from `GET /api/health`, plus three new feature cards (dark theme, ping, focus/display, edit/delete).
- **Room codes and invite links** — every room has a short code (for example `K7M-2QX`) and a copyable link.
- **Text chat with history** — messages are saved per room in `data/`, so late joiners can catch up.
- **Voice and video** — WebRTC peer-to-peer media with mute, camera, speaking detection, and audio playback handling.
- **Screen sharing** — share a tab, window, or display. Camera can stay on while sharing, and multiple shares can be cycled from the stage.
- **File and image sharing** — up to 8 MB per file, with an allow-list of image, document, and zip types.
- **Message reactions and floating reactions** — react to messages, or send an emoji that floats across the call stage.
- **Chat search** — filter messages by text, author, or file name, with highlighted matches and a result count.
- **Room tools** — save the transcript as a text file, mute notification sounds, open the shortcuts dialog, or jump straight to search.
- **Message helpers** — copy message text, click links, and highlight `@mentions` (your own name is emphasized).
- **Small-room features** — participant list, typing indicators, unread badge, raise hand, join preferences, reconnect/rejoin, and keyboard shortcuts.
- **Responsive layout** — the room stacks cleanly on phones and tablets.
- **Mic enhancement (`mic_ev1`)** — see [`mic/README.md`](./mic/README.md): WebAudio chain (high-pass/low-pass, smart gate, spectral suppressor, limiter, AGC + optional AudioWorklet), wired fail-safe after `MicFx` in rooms and server voice. Settings live in `hush:mic-settings` (`enhance`, `enhanceStrength`, `micVersion: 'ev1'`). The evolutionary plan is `mic_ev1 → mic_ev1.9 → mic_ev2` (full docs in `mic/` + `mic/CHANGELOG.md`).
- **Server sessions (A1)** — every create/join issues an opaque session token bound to device+server (`X-Session-Token` header or `sessionToken` payload, stored in `sessionStorage` as `hush:session:<serverId>`). A valid token wins over the raw `deviceId` on privileged calls; `deviceId`-only calls still work during migration.
- **Server policies (N1–N4)** — owner-only channels, 10 servers per device (plus 100 global), ownership transfer (`POST /api/servers/:id/transfer { toDeviceId }`), per-server upload quota (512 MB, `UPLOAD_QUOTA_BYTES`), crypto invites (10-char).

## Quick start

```powershell
cd "D:\P2P app"
npm.cmd install
npm.cmd start
```

Then open <http://localhost:3000>.

> On Windows PowerShell, use `npm.cmd` if script execution is disabled.

### Other scripts

```powershell
npm.cmd run dev    # restart on file changes (Node --watch)
npm.cmd test       # unit + Socket.IO integration tests
```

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
| `HUSH_TRUST_PROXY` | `0` | Set to `1` ONLY behind a known reverse proxy (else `X-Forwarded-For` is spoofable) |
| `UPLOAD_QUOTA_BYTES` | `536870912` (512 MB) | Per-server upload storage budget |
| `GIPHY_API_KEY` | *(none — GIF search disabled, direct .gif links still work)* | Giphy API key, **server-only**. Set it as an env var or in the gitignored `.env` file (`cp .env.example .env`). It is never served to browsers. |
| `SUPABASE_URL` | *(none — local server storage)* | Supabase project URL. Set together with `SUPABASE_SECRET_KEY` to enable cloud server storage. |
| `SUPABASE_SECRET_KEY` | *(none — local server storage)* | Server-only Supabase secret key. Never put it in `public/` or browser code. |
| `SUPABASE_PUBLISHABLE_KEY` | *(unused by the server)* | Optional publishable key; Hush server operations use the secret key only. |
| `HUSH_FILE_ENCRYPTION_KEY` | *(required when Supabase is enabled)* | Base64-encoded 32-byte AES-256-GCM key for server files. Back it up securely; without it encrypted files cannot be recovered. |
| `HUSH_FEEDBACK_CYCLE_DAYS` | `30` | Voting window for feature suggestions before review |
| `HUSH_FEEDBACK_GRACE_DAYS` | `2` | Grace period after review before unchecked suggestions are deleted |
| `HUSH_FEEDBACK_MAX_CHECKED` | `1` | How many top-voted open suggestions carry the ✓ |
| `HUSH_FEEDBACK_ADMIN_TOKEN` | *(none — admin routes disabled)* | Secret for `/api/feedback/admin`, sent as the `X-Feedback-Token` header. Actions: `fix-report`, `reopen-report`, `approve-suggestion`, `reopen-suggestion`, `delete-suggestion`, `run-maintenance`. |

### Supabase server storage

1. Apply [`supabase/migrations/20260321000000_hush_server_storage.sql`](./supabase/migrations/20260321000000_hush_server_storage.sql) in the Supabase SQL Editor (or with the Supabase CLI).
2. Set `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, and `HUSH_FILE_ENCRYPTION_KEY` in the gitignored `.env.local` or `.env`. Generate the file key with:

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
   ```

3. Start Hush. On first startup, local server metadata is copied to Supabase if the cloud has no server state, local server files are encrypted and migrated, and channel histories are migrated as they are opened. Once cloud state exists it is authoritative.

Run `npm.cmd run check:supabase` to verify the environment, database tables, and private Storage bucket without printing credentials or changing cloud data. Run it before starting Hush; startup may migrate local server files to Supabase.

The Supabase secret key is used only by the Node server. Server metadata and chat history are stored in the database; server uploads are AES-256-GCM encrypted before entering a private Storage bucket. Unreferenced files are marked by a daily scan and deleted after 30 days. Keep the encryption key in a secure backup—rotating or losing it without re-encrypting existing files makes those files unreadable. Room data remains local. This setup expects one Hush server process; it does not provide cross-instance write coordination. Server chat can additionally be end-to-end encrypted by browsers (see below), in which case Supabase stores only ciphertext; the storage encryption is a separate server-side layer for data at rest.

Example:

```powershell
$env:PORT = "8080"
npm.cmd start
```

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

STUN servers are configured, but there is **no TURN server**. Peers behind strict/symmetric NATs may fail to connect. This is intended for small rooms on friendly networks.

## Privacy notes

- Media is encrypted in transit by WebRTC (DTLS-SRTP) and travels peer-to-peer.
- **Room chat (`/r/<code>`) is not end-to-end encrypted.** Room messages are stored on the Hush server, or in Supabase when configured. Anyone with the room link can join and read its history.
- **Permanent servers (`/s/<id>`) can be end-to-end encrypted.** When a server has E2EE enabled, message text, replies, edits, forwards, attachment bytes, and attachment names/MIME types are encrypted in the browser with AES-256-GCM before they leave the device. The Hush server and Supabase store only ciphertext plus a public SHA-256 key fingerprint (`kid`); they never receive the key.
- **Server E2EE still exposes metadata.** The server can see server/channel/member names, author display names, message timing and ciphertext sizes, reactions, edits/deletes, and which device sent what. It cannot read message or file contents, but it can still delete or withhold data.
- **The server key is a shared group key.** Anyone with the key or the key-bearing invite link can read and forge messages. There is no forward secrecy, no post-compromise security, and no per-device identity signature. Keys live in `localStorage`, so XSS or device malware can steal them. Losing the key permanently locks encrypted history.
- There is no authentication. Anyone with a room link can join; anyone with a server invite and its key can read the server.
- Room history is capped at 200 messages per room and is purged after 7 days of file inactivity. Empty rooms are dropped after 30 minutes of inactivity.
- Uploaded files are served from `/uploads` with a restrictive content security policy.

Do not use this demo for sensitive conversations without adding authentication and a TURN server. For permanent servers, also enable E2EE and treat invite links containing `#key=` as secrets; standalone rooms have no end-to-end encryption.

## Server end-to-end encryption

Server E2EE is on by default for servers created through the web UI when
`crypto.subtle` is available, and can be enabled later by the owner from the
server settings panel. It applies to permanent servers (`/s/<id>`), **not** to
standalone rooms (`/r/<code>`).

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
- 8 MB per upload
- Room codes: 4–12 alphanumeric characters
- Display names: 32 characters

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `/` | Jump to chat search |
| `?` | Open the shortcuts dialog |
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

Shortcuts are ignored while you are typing in a field.

## Tests

```powershell
npm.cmd test
```

The suite covers room helpers, message and reaction persistence, HTTP health/room endpoints, a two-client chat/reaction/presence flow, the 12-person room cap, server E2EE (envelope validation, AES-GCM round-trips, key-code/invite/storage formats, encrypted send/edit/reply/forward/file upload, plaintext rejection, owner enablement, and signalling relay), and the bilingual UI: dictionary completeness, placeholder parity, used-key coverage, static HTML coverage, early language boot, and the developer credit on every page.

Static checks also run with `node --check` on every browser module.
