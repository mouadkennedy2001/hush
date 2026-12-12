/**
 * Official-host failover for the hosted Hush deployments (v15.4.1).
 *
 * The two official sites mirror each other:
 *   https://hush-u0w6.onrender.com   <->   https://hush-five-chi.vercel.app
 *
 * When this page is served from one official host, we quietly check
 * /api/health (same-origin, so the status is readable). A healthy Hush
 * answers JSON { ok: true }. A rate-limited host (429), a still-booting
 * one (503 / HTML error page), a timeout, or a network failure means the
 * visitor is better served by the twin host — so we redirect to the same
 * path, query and hash (room codes and server invite keys ride along in
 * the URL/fragment) on the other official origin. A session guard stops
 * any bounce loop if both hosts are down.
 *
 * Non-official origins (localhost, self-hosted) are completely untouched.
 */

/** The official mirror pair: host -> twin origin. */
export const OFFICIAL_HOST_PAIR = Object.freeze({
  'hush-u0w6.onrender.com': 'https://hush-five-chi.vercel.app',
  'hush-five-chi.vercel.app': 'https://hush-u0w6.onrender.com'
});

const GUARD_KEY = 'hush:failoverAt';
const GUARD_WINDOW_MS = 120_000;
const PROBE_TIMEOUT_MS = 8_000;

function redirectTo(otherOrigin) {
  try {
    sessionStorage.setItem(GUARD_KEY, String(Date.now()));
  } catch { /* storage unavailable: redirect anyway, loop guard is best-effort */ }
  window.location.assign(
    otherOrigin + window.location.pathname + window.location.search + window.location.hash
  );
}

/**
 * Start one health check against the current origin. Safe to call on any
 * page/host: it no-ops outside the official pair.
 */
export function initServerFailover() {
  let otherOrigin;
  try {
    otherOrigin = OFFICIAL_HOST_PAIR[window.location.host.toLowerCase()];
  } catch {
    return;
  }
  if (!otherOrigin) return;

  try {
    const last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
    if (last && Date.now() - last < GUARD_WINDOW_MS) return;
  } catch { /* ignore and probe */ }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  fetch('/api/health', { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
    .then(async (response) => {
      clearTimeout(timer);
      let healthy = response.ok;
      if (healthy) {
        // A booting/rate-limited edge may answer 200 with an HTML page;
        // only a JSON health payload with ok:true counts as healthy.
        try {
          const data = await response.json();
          healthy = Boolean(data && data.ok === true);
        } catch {
          healthy = false;
        }
      }
      if (!healthy) redirectTo(otherOrigin);
    })
    .catch(() => {
      clearTimeout(timer);
      redirectTo(otherOrigin);
    });
}
