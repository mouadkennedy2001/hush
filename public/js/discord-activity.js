// Discord Embedded App Activity bootstrap for Hush.
// Runs only when the page is opened inside a Discord Activity (or explicitly
// with ?discord=1). Loads the self-hosted Embedded App SDK bundle lazily so
// normal browser visitors never download it.
(function (root) {
  'use strict';

  var CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function isDiscordActivityContext(locationLike) {
    var loc = locationLike || (typeof window !== 'undefined' ? window.location : null);
    if (!loc) return false;
    var host = String(loc.hostname || '').toLowerCase();
    if (host === 'discordsays.com' || host.endsWith('.discordsays.com')) return true;
    var params = new URLSearchParams(String(loc.search || ''));
    if (params.get('discord') === '1' || params.get('discordActivity') === 'true') return true;
    if (params.has('frame_id') && params.has('instance_id')) return true;
    return false;
  }

  function localFallbackCode(input) {
    // FNV-1a 32-bit used only if SubtleCrypto is unavailable (non-HTTPS tests).
    var h = 0x811c9dc5;
    var s = String(input);
    for (var i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    var bytes = [];
    for (var b = 0; b < 6; b += 1) {
      bytes.push((h >>> (b % 4) * 8) & 0xff);
    }
    var out = '';
    for (var j = 0; j < 6; j += 1) out += CODE_ALPHABET[bytes[j] % CODE_ALPHABET.length];
    return out;
  }

  async function discordRoomCode(input) {
    var text = 'hush-discord-room:v1:' + String(input || '');
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      var bytes = new Uint8Array(buf);
      var out = '';
      for (var i = 0; i < 6; i += 1) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      return out;
    }
    return localFallbackCode(text);
  }

  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error(label || 'timeout'));
      }, ms);
      Promise.resolve(promise).then(function (value) {
        clearTimeout(timer);
        resolve(value);
      }, function (err) {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function loadSdkScript() {
    if (root.DiscordEmbeddedAppSDK && root.DiscordEmbeddedAppSDK.DiscordSDK) {
      return Promise.resolve(root.DiscordEmbeddedAppSDK);
    }
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = '/js/vendor/discord-embedded-app-sdk.js';
      script.async = true;
      script.onload = function () {
        if (root.DiscordEmbeddedAppSDK && root.DiscordEmbeddedAppSDK.DiscordSDK) resolve(root.DiscordEmbeddedAppSDK);
        else reject(new Error('discord-sdk-missing'));
      };
      script.onerror = function () { reject(new Error('discord-sdk-load-failed')); };
      document.head.appendChild(script);
    });
  }

  function showStatus(message) {
    try {
      var el = document.getElementById('discord-activity-status');
      if (!el) {
        el = document.createElement('div');
        el.id = 'discord-activity-status';
        el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:9999;background:#1e1f22;color:#f2f3f5;border:1px solid rgba(255,255,255,.16);border-radius:10px;padding:10px 14px;font:13px/1.4 system-ui,sans-serif;max-width:92vw;box-shadow:0 6px 24px rgba(0,0,0,.35)';
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = message;
    } catch { /* ignore */ }
  }

  function prefillAndJoin(displayName) {
    if (!displayName) return;
    var nameInput = document.getElementById('name-input');
    if (nameInput) {
      nameInput.value = String(displayName).slice(0, 32);
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    var attempts = 0;
    var timer = setInterval(function () {
      attempts += 1;
      var gate = document.getElementById('join-gate');
      var joinBtn = document.getElementById('join-btn');
      var form = document.getElementById('join-form');
      if (gate && gate.offsetParent === null && attempts > 4) {
        clearInterval(timer);
        return;
      }
      if (joinBtn && !joinBtn.disabled && form) {
        clearInterval(timer);
        if (form.requestSubmit) form.requestSubmit();
        else joinBtn.click();
        return;
      }
      if (attempts > 60) clearInterval(timer);
    }, 500);
  }

  async function initDiscordActivity() {
    if (!isDiscordActivityContext()) return false;
    try {
      var cfgRes = await fetch('/api/discord/config', { cache: 'no-store' });
      var cfg = await cfgRes.json();
      if (!cfg || !cfg.enabled || !cfg.clientId) return false;

      var sdkModule = await loadSdkScript();
      var sdk = new sdkModule.DiscordSDK(cfg.clientId);
      showStatus('Connecting to Discord…');
      await withTimeout(sdk.ready(), 15000, 'discord-ready-timeout');

      var authCode = await withTimeout(sdk.authorize({
        client_id: cfg.clientId,
        response_type: 'code',
        state: '',
        prompt: 'none',
        scope: ['identify']
      }), 15000, 'discord-authorize-timeout');

      var tokenRes = await fetch('/api/discord/activity/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: authCode && authCode.code ? authCode.code : '' })
      });
      var tokenData = await tokenRes.json();
      if (!tokenRes.ok || !tokenData || !tokenData.access_token) {
        throw new Error('discord-token-failed');
      }

      var auth = await withTimeout(sdk.authenticate({ access_token: tokenData.access_token }), 15000, 'discord-auth-timeout');
      var user = auth && auth.user ? auth.user : {};
      var displayName = String(user.global_name || user.username || '').trim();

      var roomRes = await fetch('/api/discord/room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId: String(sdk.channelId || ''),
          instanceId: String(sdk.instanceId || '')
        })
      });
      var roomData = await roomRes.json();
      if (!roomRes.ok || !roomData || !roomData.code) {
        // Fallback to a deterministic code if server mapping is unavailable.
        roomData = { code: await discordRoomCode(sdk.channelId || sdk.instanceId || cfg.clientId) };
      }

      var code = roomData.code;
      var targetMatch = window.location.pathname.match(/^\/r\/([^/?#]+)\/?$/i);
      var currentCode = targetMatch ? targetMatch[1].toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
      if (currentCode !== code) {
        window.location.replace('/r/' + code + '?discord=1');
        return true;
      }

      prefillAndJoin(displayName);
      showStatus('Connected to Discord Activity · Room ' + code);
      return true;
    } catch (error) {
      showStatus('Discord Activity connection failed. You can still join manually.');
      return false;
    }
  }

  root.HushDiscordActivity = {
    isDiscordActivityContext: isDiscordActivityContext,
    discordRoomCode: discordRoomCode,
    initDiscordActivity: initDiscordActivity
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = root.HushDiscordActivity;
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    var start = function () {
      if (isDiscordActivityContext()) void initDiscordActivity();
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }
}(typeof globalThis !== 'undefined' ? globalThis : this));
