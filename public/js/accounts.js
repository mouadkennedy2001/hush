/**
 * Account button + dialog (v15.12): email/password sign-in and
 * registration (Supabase Auth server-side when configured, local
 * fallback otherwise), session persistence, and the "My devices"
 * panel with instant revocation + manual key rotation.
 *
 * Guest mode stays the default: without an account nothing changes,
 * the device simply registers its public key (device-keys.js) so
 * room-key wrapping works later. Passwords are sent once to the API
 * and never stored; only the opaque session token is kept locally.
 */

import { getLanguage } from './i18n.js';
import { getDeviceId } from './servers.js';
import { getOrCreateDeviceKeys, registerDeviceKeyWithServer } from './device-keys.js';

const TOKEN_KEY = 'hush:account-token';
const ACCOUNT_KEY = 'hush:account';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

export function getAccountToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}

function saveAccountSession(token, account) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
    if (account) localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ email: account.email || '', keyEpoch: account.keyEpoch || 1 }));
    else localStorage.removeItem(ACCOUNT_KEY);
  } catch { /* storage unavailable: session lives for this page only */ }
}

function savedAccount() {
  try { return JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null'); } catch { return null; }
}

function authHeaders(token = getAccountToken()) {
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}`, 'X-Hush-Device': getDeviceId() } : {})
  };
}

async function devicePayload() {
  try {
    const keys = await getOrCreateDeviceKeys();
    return { deviceId: getDeviceId(), fingerprint: keys.fingerprint, publicKey: keys.publicRaw, deviceLabel: 'Hush device' };
  } catch {
    return { deviceId: getDeviceId() };
  }
}

export async function registerAccount({ email, password }) {
  const res = await fetch('/api/accounts/register', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ email, password, ...(await devicePayload()) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'register-failed');
  saveAccountSession(data.token, data.account);
  return data;
}

export async function loginAccount({ email, password }) {
  const res = await fetch('/api/accounts/login', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ email, password, ...(await devicePayload()) })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'login-failed');
  saveAccountSession(data.token, data.account);
  return data;
}

export async function logoutAccount() {
  const token = getAccountToken();
  saveAccountSession('', null);
  if (!token) return;
  try {
    await fetch('/api/accounts/logout', { method: 'POST', headers: authHeaders(token), body: '{}' });
  } catch { /* already signed out locally */ }
}

export async function fetchMyDevices() {
  const res = await fetch('/api/accounts/devices', { headers: authHeaders(), cache: 'no-store' });
  if (!res.ok) throw new Error('devices-failed');
  const data = await res.json().catch(() => ({}));
  return Array.isArray(data.devices) ? data.devices : [];
}

export async function fetchMyAccount() {
  const res = await fetch('/api/accounts/me', { headers: authHeaders(), cache: 'no-store' });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

export async function revokeDevice(deviceId) {
  const res = await fetch(`/api/accounts/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    headers: authHeaders()
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'revoke-failed');
  if (deviceId === getDeviceId()) saveAccountSession('', null);
  return data;
}

export async function rotateMyKeys() {
  const res = await fetch('/api/accounts/rotate-keys', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ revokeOtherDevices: true })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'rotate-failed');
  // Local copies of the old-epoch server group keys are destroyed too,
  // so this browser must fetch fresh wrapped keys after rotating.
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('hush:e2ee:')) localStorage.removeItem(key);
    }
  } catch { /* ignore */ }
  return data;
}

function errorMessage(error) {
  const code = String(error?.message || error || '');
  const table = {
    'invalid-credentials': pick('Email or password is incorrect.', 'البريد أو كلمة المرور غير صحيحة.'),
    'email-in-use': pick('An account with this email already exists. Sign in instead.', 'يوجد حساب بهذا البريد مسبقًا. سجّل الدخول بدلًا من ذلك.'),
    'weak-password': pick('Password must be at least 8 characters.', 'كلمة المرور يجب أن تكون 8 أحرف على الأقل.'),
    'invalid-email': pick('Enter a valid email address.', 'أدخل بريدًا إلكترونيًا صحيحًا.'),
    'email-not-confirmed': pick('Confirm the email from your inbox, then sign in.', 'أكّد البريد من صندوق الوارد ثم سجّل الدخول.'),
    'auth-rate-limited': pick('Too many attempts — wait a moment and try again.', 'محاولات كثيرة — انتظر قليلًا ثم حاول مجددًا.'),
    'invalid-email': pick('This email address cannot be used.', 'لا يمكن استخدام هذا البريد الإلكتروني.')
  };
  return table[code] || code;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

let dialog = null;
let statusEl = null;
let devicesEl = null;
let accountButton = null;

function setStatus(text, isError = false) {
  if (!statusEl) return;
  statusEl.hidden = !text;
  statusEl.textContent = text || '';
  statusEl.classList.toggle('is-error', Boolean(text && isError));
}

function refreshButtonLabel() {
  if (!accountButton) return;
  const account = savedAccount();
  accountButton.textContent = account?.email
    ? pick('Account', 'الحساب')
    : pick('Account', 'الحساب');
  accountButton.title = account?.email || pick('Sign in to Hush', 'سجّل الدخول إلى Hush');
}

async function renderDevices() {
  if (!devicesEl) return;
  devicesEl.replaceChildren();
  if (!getAccountToken()) return;
  let devices = [];
  try {
    devices = await fetchMyDevices();
  } catch {
    devicesEl.appendChild(el('p', 'account-note', pick('Could not load your devices.', 'تعذّر تحميل أجهزتك.')));
    return;
  }
  devicesEl.appendChild(el('h3', 'account-subtitle', pick('My devices', 'أجهزتي')));
  for (const device of devices) {
    const row = el('div', 'account-device');
    const info = el('span', 'account-device-info',
      `${device.label || pick('Hush device', 'جهاز Hush')}${device.fingerprint ? ` · ${device.fingerprint.slice(0, 8)}` : ''}${device.revoked ? ` · ${pick('revoked', 'ملغي')}` : ''}`);
    row.appendChild(info);
    if (!device.revoked) {
      const revoke = el('button', 'btn btn-quiet btn-sm account-revoke', pick('Revoke', 'إلغاء'));
      revoke.type = 'button';
      revoke.addEventListener('click', async () => {
        try {
          await revokeDevice(device.deviceId);
          setStatus(pick('Device revoked. Its sessions stopped immediately.', 'أُلغي الجهاز. توقفت جلساته فورًا.'));
          refreshButtonLabel();
          await renderDevices();
        } catch (error) {
          setStatus(errorMessage(error), true);
        }
      });
      row.appendChild(revoke);
    }
    devicesEl.appendChild(row);
  }

  const rotate = el('button', 'btn btn-quiet btn-sm account-rotate', pick('Rotate keys now', 'دوّر المفاتيح الآن'));
  rotate.type = 'button';
  rotate.addEventListener('click', async () => {
    try {
      const result = await rotateMyKeys();
      setStatus(pick(
        `Keys rotated (epoch ${result.keyEpoch}). Other devices were signed out; this browser will fetch fresh room keys.`,
        `تم التدوير (الجيل ${result.keyEpoch}). تم تسجيل خروج الأجهزة الأخرى؛ سيجلب هذا المتصفح مفاتيح غرف جديدة.`
      ));
      await renderDevices();
    } catch (error) {
      setStatus(errorMessage(error), true);
    }
  });
  devicesEl.appendChild(rotate);

  const logout = el('button', 'btn btn-quiet btn-sm account-logout', pick('Sign out', 'تسجيل الخروج'));
  logout.type = 'button';
  logout.addEventListener('click', async () => {
    await logoutAccount();
    refreshButtonLabel();
    setStatus(pick('Signed out. You are browsing as a guest again.', 'تم تسجيل الخروج. عدت ضيفًا.'));
    await renderDevices();
  });
  devicesEl.appendChild(logout);
}

function buildDialog() {
  dialog = el('dialog', 'account-dialog');
  dialog.id = 'account-dialog';
  const inner = el('div', 'account-inner');
  inner.appendChild(el('h2', 'account-title', pick('Hush account', 'حساب Hush')));
  inner.appendChild(el('p', 'account-note', pick(
    'Optional: accounts link your devices, wallet and keys. Guests keep working with no account — this device key is registered either way.',
    'اختياري: الحساب يربط أجهزتك ومحفظتك ومفاتيحك. الضيف يعمل بدون حساب — ومفتاح هذا الجهاز يُسجَّل في الحالتين.'
  )));

  const form = el('form', 'account-form');
  const emailLabel = el('label', 'account-field', pick('Email', 'البريد الإلكتروني'));
  const email = el('input', 'account-input');
  email.type = 'email'; email.name = 'email'; email.required = true; email.autocomplete = 'email';
  email.placeholder = 'you@example.com';
  emailLabel.appendChild(email);
  const passLabel = el('label', 'account-field', pick('Password', 'كلمة المرور'));
  const password = el('input', 'account-input');
  password.type = 'password'; password.name = 'password'; password.required = true; password.autocomplete = 'current-password';
  password.minLength = 8;
  passLabel.appendChild(password);
  form.append(emailLabel, passLabel);

  const actions = el('div', 'account-actions');
  const loginBtn = el('button', 'btn btn-primary btn-sm', pick('Sign in', 'تسجيل الدخول'));
  loginBtn.type = 'button';
  const registerBtn = el('button', 'btn btn-quiet btn-sm', pick('Create account', 'إنشاء حساب'));
  registerBtn.type = 'button';
  actions.append(loginBtn, registerBtn);
  form.appendChild(actions);

  const runAuth = async (fn) => {
    setStatus('');
    try {
      await fn({ email: email.value, password: password.value });
      refreshButtonLabel();
      setStatus(pick('Signed in.', 'تم تسجيل الدخول.'));
      await renderDevices();
    } catch (error) {
      setStatus(errorMessage(error), true);
    }
  };
  loginBtn.addEventListener('click', () => runAuth(loginAccount));
  registerBtn.addEventListener('click', () => runAuth(registerAccount));

  statusEl = el('p', 'account-status');
  statusEl.hidden = true;
  devicesEl = el('div', 'account-devices');
  const close = el('button', 'btn btn-quiet btn-sm account-close', pick('Close', 'إغلاق'));
  close.type = 'button';
  close.addEventListener('click', () => dialog?.close());

  inner.append(form, statusEl, devicesEl, close);
  dialog.appendChild(inner);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  document.body.appendChild(dialog);
}

export function initAccounts() {
  if (typeof document === 'undefined') return;
  accountButton = document.querySelector('[data-account-btn]');
  if (!accountButton) {
    const anchor = document.querySelector('.nav-core, .nav-actions, .store-topbar-actions, .room-bar-actions');
    if (!anchor) return;
    accountButton = el('button', 'btn btn-quiet btn-sm account-btn', pick('Account', 'الحساب'));
    accountButton.type = 'button';
    accountButton.setAttribute('data-account-btn', '');
    accountButton.setAttribute('aria-haspopup', 'dialog');
    anchor.prepend(accountButton);
  }
  if (accountButton.dataset.accountBound === '1') return;
  accountButton.dataset.accountBound = '1';
  if (!dialog) buildDialog();
  refreshButtonLabel();

  accountButton.addEventListener('click', async () => {
    if (!dialog) buildDialog();
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
    // Register/link this device's public key silently (guest or account).
    registerDeviceKeyWithServer({ token: getAccountToken() }).catch(() => {});
    renderDevices().catch(() => {});
  });

  // Signed-in sessions silently re-link the device key on landing pages.
  if (getAccountToken()) {
    fetchMyAccount().then((me) => {
      if (me?.account) saveAccountSession(getAccountToken(), me.account);
      else saveAccountSession('', null);
      refreshButtonLabel();
    }).catch(() => {});
  }
}
