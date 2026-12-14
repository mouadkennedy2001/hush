# Hush production TURN (coturn)

Self-hosted coturn with short-lived HMAC credentials. The browser never
sees the shared secret: `GET /api/ice` mints
`username = <expiry>:<label>` and
`credential = base64(HMAC-SHA1(TURN_SECRET, username))` per request
(`src/ice.js`), and coturn verifies them via `use-auth-secret`.

## Server environment

| Variable | Meaning |
| --- | --- |
| `TURN_URLS` | Comma-separated coturn URLs, e.g. `turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp` |
| `TURN_SECRET` | Long random secret — must match `static-auth-secret` in `coturn.conf` |
| `TURN_TTL_SECONDS` | Credential lifetime (60–86400, production recommendation: 600) |
| `TURN_LABEL` | Optional username label slug (default `hush`) |
| `TURN_DISABLED=1` | Return STUN only (break-glass) |

When `TURN_SECRET` + `TURN_URLS` are set, `/api/ice` reports
`turn.backend: "selfhosted"`. Without them Hush falls back to the public
Open Relay endpoint so calls keep working out of the box.

## Run

1. Put a long random secret in `coturn.conf` (`static-auth-secret=...`).
2. `docker compose -f deploy/coturn/docker-compose.yml up -d`
   (host networking, so relayed UDP ports work behind most NATs).
3. Set the Hush server env vars above and restart Hush.
4. Verify: `curl https://your-hush-host/api/ice` — the TURN username
   prefix is a unix expiry ~`TURN_TTL_SECONDS` ahead, and the credential
   is not the secret itself.

Open ports: 3478/udp + 3478/tcp (relay range is handled by host mode).
Keep `denied-peer-ip` private ranges in `coturn.conf` so the relay
cannot be abused as an SSRF/private-network scanner.
