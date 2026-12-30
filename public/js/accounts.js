/**
 * Account button + dialog (v15.12): email/password sign-in and
 * registration (Supabase Auth server-side when configured, local
 * fallback otherwise), session persistence, and the "My devices"
 * panel with instant revocation + manual key rotation.
 *
 * Guest mode stays the default: without an account nothing changes,
 * the device simply registers its public key (device-keys.js) so
 * room-key wrapping works later. Passwords are sent once to the API
 * and never stored; only the opaque session token is kept, in the
 * IndexedDB secret vault (secret-vault.js, v15.25 — legacy
 * localStorage tokens are migrated on first use). The account email
 * + key epoch in ACCOUNT_KEY are display metadata, not secrets, and
 * stay in localStorage.
 */

import { getLanguage } from './i18n.js';
import { getDeviceId } from './servers.js';
import { getOrCreateDeviceKeys, registerDeviceKeyWithServer } from './device-keys.js';
import {
  ACCOUNT_TOKEN_SECRET, initSecretVault, peekSecret, setSecret, deleteSecret,
  clearSecretsByPrefix, flushSecretWrites
} from './secret-vault.js';

const TOKEN_KEY = 'hush:account-token';
const ACCOUNT_KEY = 'hush:account';

function pick(en, ar) {
  return String(getLanguage() || 'en').toLowerCase().startsWith('ar') ? ar : en;
}

export function getAccountToken() {
  try { return peekSecret(ACCOUNT_TOKEN_SECRET) || ''; } catch { return ''; }
}

function saveAccountSession(token, account) {
  try {
    if (token) setSecret(ACCOUNT_TOKEN_SECRET, token);
    else deleteSecret(ACCOUNT_TOKEN_SECRET);
    // Drop the legacy slot so a pre-v15.25 token can never shadow the vault.
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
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
    return {
      deviceId: getDeviceId(),
      fingerprint: keys.fingerprint,
      publicKey: keys.publicRaw,
      signingPublicKey: keys.signingPublicRaw || '',
      deviceLabel: 'Hush device'
    };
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
  await flushSecretWrites();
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
  await flushSecretWrites();
  return data;
}

/* v15.14: password reset + email verification (Resend-backed). The
 * forgot/resend calls are intentionally generic server-side, so the UI
 * always says "if an account exists…" and never confirms an address. */
export async function requestPasswordReset(email) {
  const res = await fetch('/api/accounts/forgot', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ email })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'reset-request-failed');
  return data;
}

export async function resendVerificationEmail(email) {
  const res = await fetch('/api/accounts/resend-verification', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ email })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'verify-request-failed');
  return data;
}

export async function verifyEmailToken(token) {
  const res = await fetch('/api/accounts/verify', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ token })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'verify-failed');
  if (data.account) saveAccountSession(getAccountToken(), data.account);
  return data;
}

export async function resetAccountPassword(token, password) {
  const res = await fetch('/api/accounts/reset', {
    method: 'POST',
    headers: authHeaders(''),
    body: JSON.stringify({ token, password })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'reset-failed');
  // A completed reset revokes every server session by design.
  saveAccountSession('', null);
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
  // Keys live in the secret vault (v15.25); clearSecretsByPrefix also
  // sweeps any not-yet-migrated legacy localStorage slots.
  try {
    await initSecretVault();
    await clearSecretsByPrefix('hush:e2ee:');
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
    'invalid-token': pick('This link is invalid or has expired. Request a new one.', 'هذا الرابط غير صالح أو منتهٍ. اطلب رابطًا جديدًا.'),
    'auth-upstream': pick('The authentication service is unavailable. Try again shortly.', 'خدمة الدخول غير متاحة حاليًا. حاول مجددًا بعد قليل.'),
    'rate-limited': pick('Too many attempts — wait a moment and try again.', 'محاولات كثيرة — انتظر قليلًا ثم حاول مجددًا.')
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
/* v15.14 reset-mode plumbing (entered from ?resetToken= email links). */
let resetToken = '';
let resetBlockEl = null;
let newPasswordEl = null;
let emailFieldEl = null;
let passFieldEl = null;
let actionsEl = null;
let extraActionsEl = null;

function enterResetMode(token) {
  resetToken = String(token || '');
  if (!resetToken) return;
  if (resetBlockEl) resetBlockEl.hidden = false;
  if (emailFieldEl) emailFieldEl.hidden = true;
  if (passFieldEl) passFieldEl.hidden = true;
  if (actionsEl) actionsEl.hidden = true;
  if (extraActionsEl) extraActionsEl.hidden = true;
  try { newPasswordEl?.focus(); } catch { /* focus is best-effort */ }
}

function exitResetMode() {
  resetToken = '';
  if (newPasswordEl) newPasswordEl.value = '';
  if (resetBlockEl) resetBlockEl.hidden = true;
  if (emailFieldEl) emailFieldEl.hidden = false;
  if (passFieldEl) passFieldEl.hidden = false;
  if (actionsEl) actionsEl.hidden = false;
  if (extraActionsEl) extraActionsEl.hidden = false;
}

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
  await initSecretVault();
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
  emailFieldEl = emailLabel;
  const passLabel = el('label', 'account-field', pick('Password', 'كلمة المرور'));
  passFieldEl = passLabel;
  const password = el('input', 'account-input');
  password.type = 'password'; password.name = 'password'; password.required = true; password.autocomplete = 'current-password';
  password.minLength = 8;
  // v15.14: show/hide toggle so mistyped passwords are visible before submit.
  const passRow = el('div', 'account-pass-row');
  const showPassBtn = el('button', 'btn btn-quiet btn-sm account-show-pass', pick('Show', 'إظهار'));
  showPassBtn.type = 'button';
  showPassBtn.setAttribute('aria-pressed', 'false');
  showPassBtn.addEventListener('click', () => {
    const showing = password.type === 'text';
    password.type = showing ? 'password' : 'text';
    showPassBtn.setAttribute('aria-pressed', String(!showing));
    showPassBtn.textContent = showing ? pick('Show', 'إظهار') : pick('Hide', 'إخفاء');
    try { password.focus(); } catch { /* focus is best-effort */ }
  });
  passRow.append(password, showPassBtn);
  passLabel.appendChild(passRow);

  // v15.14: forgot-password + resend-verification links (generic replies).
  const extraActionsElLocal = el('div', 'account-extra-actions');
  extraActionsEl = extraActionsElLocal;
  const mailAction = async (fn, sentText) => {
    const address = email.value.trim();
    if (!address) {
      setStatus(pick('Enter your email above first.', 'أدخل بريدك أعلاه أولًا.'), true);
      try { email.focus(); } catch { /* focus is best-effort */ }
      return;
    }
    setStatus(pick('Sending…', 'جارٍ الإرسال…'));
    try {
      await fn(address);
      setStatus(sentText);
    } catch (error) {
      setStatus(errorMessage(error), true);
    }
  };
  const forgotBtn = el('button', 'btn btn-quiet btn-sm account-link-btn', pick('Forgot password?', 'نسيت كلمة المرور؟'));
  forgotBtn.type = 'button';
  forgotBtn.addEventListener('click', () => mailAction(
    requestPasswordReset,
    pick('If an account exists for that email, a reset link is on its way.', 'إن وُجد حساب بهذا البريد، فسيصلك رابط إعادة التعيين.')
  ));
  const resendBtn = el('button', 'btn btn-quiet btn-sm account-link-btn', pick('Resend verification email', 'إعادة إرسال رسالة التحقق'));
  resendBtn.type = 'button';
  resendBtn.addEventListener('click', () => mailAction(
    resendVerificationEmail,
    pick('If that account still needs verification, a new email is on its way.', 'إذا كان الحساب ما يزال يحتاج تحققًا، فستصلك رسالة جديدة.')
  ));
  extraActionsElLocal.append(forgotBtn, resendBtn);
  form.append(emailLabel, passLabel, extraActionsElLocal);

  const actions = el('div', 'account-actions');
  actionsEl = actions;
  const loginBtn = el('button', 'btn btn-primary btn-sm', pick('Sign in', 'تسجيل الدخول'));
  loginBtn.type = 'button';
  const registerBtn = el('button', 'btn btn-quiet btn-sm', pick('Create account', 'إنشاء حساب'));
  registerBtn.type = 'button';
  actions.append(loginBtn, registerBtn);
  form.appendChild(actions);

  // v15.14: reset block — shown only when arriving from a reset email link.
  resetBlockEl = el('div', 'account-reset-block');
  resetBlockEl.hidden = true;
  const newPassLabel = el('label', 'account-field', pick('New password', 'كلمة المرور الجديدة'));
  newPasswordEl = el('input', 'account-input');
  newPasswordEl.type = 'password';
  newPasswordEl.name = 'newPassword';
  newPasswordEl.required = true;
  newPasswordEl.minLength = 8;
  newPasswordEl.autocomplete = 'new-password';
  newPassLabel.appendChild(newPasswordEl);
  const resetBtn = el('button', 'btn btn-primary btn-sm', pick('Reset password', 'إعادة تعيين كلمة المرور'));
  resetBtn.type = 'button';
  const doReset = async () => {
    setStatus('');
    try {
      await resetAccountPassword(resetToken, newPasswordEl.value);
      exitResetMode();
      refreshButtonLabel();
      setStatus(pick('Password changed. Sign in with your new password.', 'تم تغيير كلمة المرور. سجّل الدخول بها الآن.'));
      await renderDevices();
    } catch (error) {
      setStatus(errorMessage(error), true);
    }
  };
  resetBtn.addEventListener('click', doReset);
  resetBlockEl.append(newPassLabel, resetBtn);
  form.appendChild(resetBlockEl);

  const runAuth = async (fn, { isRegister = false } = {}) => {
    setStatus('');
    try {
      const result = await fn({ email: email.value, password: password.value });
      refreshButtonLabel();
      if (isRegister && result?.account && result.account.emailVerified === false) {
        setStatus(pick(
          'Account created. We sent a verification email — open it to verify your address.',
          'تم إنشاء الحساب. أرسلنا رسالة تحقق — افتحها لتأكيد بريدك.'
        ));
      } else {
        setStatus(pick('Signed in.', 'تم تسجيل الدخول.'));
      }
      await renderDevices();
    } catch (error) {
      setStatus(errorMessage(error), true);
    }
  };
  loginBtn.addEventListener('click', () => runAuth(loginAccount));
  registerBtn.addEventListener('click', () => runAuth(registerAccount, { isRegister: true }));
  // Enter key submits like the primary button (login, or reset in reset mode).
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (resetToken) doReset();
    else runAuth(loginAccount);
  });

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

export async function initAccounts() {
  if (typeof document === 'undefined') return;
  // Warm the secret vault (IndexedDB load + legacy migration) before
  // any synchronous token reads below. Never rejects.
  await initSecretVault();
  accountButton = document.querySelector('[data-account-btn]');
  if (!accountButton) {
    // Prefer .nav-core explicitly: a selector LIST returns the first match
    // in document order, so '.nav-core, .nav-actions' matched the .nav-actions
    // ancestor on the landing page — leaving the button a loose grid item
    // that dropped onto its own stretched row at <=680px (v15.14.1).
    const anchor = document.querySelector('.nav-core')
      || document.querySelector('.nav-actions')
      || document.querySelector('.store-topbar-actions')
      || document.querySelector('.room-bar-actions');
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

  const openDialog = async () => {
    await initSecretVault();
    if (!dialog) buildDialog();
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
    // Register/link this device's public key silently (guest or account).
    registerDeviceKeyWithServer({ token: getAccountToken() }).catch(() => {});
    renderDevices().catch(() => {});
  };
  accountButton.addEventListener('click', openDialog);

  // v15.14: email links land here (?verifyToken= / ?resetToken=). Consume
  // the parameter from the URL immediately (history + back button must
  // not resurrect a single-use token), then act. Fully guarded: links
  // are optional, page wiring is not (v15.12.1 lesson).
  try {
    const params = new URLSearchParams(window.location.search || '');
    const verifyToken = params.get('verifyToken') || '';
    const linkResetToken = params.get('resetToken') || '';
    if (verifyToken || linkResetToken) {
      const cleaned = new URL(window.location.href);
      cleaned.searchParams.delete('verifyToken');
      cleaned.searchParams.delete('resetToken');
      window.history?.replaceState?.(null, '', `${cleaned.pathname}${cleaned.search}${cleaned.hash}`);
    }
    if (linkResetToken) {
      openDialog();
      enterResetMode(linkResetToken);
      setStatus(pick('Choose a new password (at least 8 characters).', 'اختر كلمة مرور جديدة (8 أحرف على الأقل).'));
    } else if (verifyToken) {
      openDialog();
      setStatus(pick('Verifying your email…', 'جارٍ تأكيد بريدك…'));
      verifyEmailToken(verifyToken)
        .then(() => {
          refreshButtonLabel();
          setStatus(pick('Email verified. Thanks!', 'تم تأكيد البريد. شكرًا!'));
        })
        .catch((error) => setStatus(errorMessage(error), true));
    }
  } catch { /* account links must never break page init */ }

  // Signed-in sessions silently re-link the device key on landing pages.
  if (getAccountToken()) {
    fetchMyAccount().then((me) => {
      if (me?.account) saveAccountSession(getAccountToken(), me.account);
      else saveAccountSession('', null);
      refreshButtonLabel();
    }).catch(() => {});
  }
}
