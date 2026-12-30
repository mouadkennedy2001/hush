import { deviceProofHeaders } from './device-keys.js';

const DATABASE_NAME = 'hush-profile';
const STORE_NAME = 'profiles';
const PROFILE_KEY = 'default';
const FALLBACK_KEY = 'hush:profile';

function normalizeProfile(profile = {}) {
  return {
    name: String(profile.name || '').trim().slice(0, 32),
    pictureUrl: /^\/uploads\/profiles\/[A-Za-z0-9-]{8,64}\.(?:png|jpg|webp|gif)(?:\?v=\d+)?$/.test(String(profile.pictureUrl || ''))
      ? String(profile.pictureUrl)
      : ''
  };
}

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('indexeddb-unavailable'));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexeddb-open-failed'));
  });
}

async function readIndexedProfile() {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(PROFILE_KEY);
    request.onsuccess = () => { database.close(); resolve(request.result || null); };
    request.onerror = () => { database.close(); reject(request.error || new Error('indexeddb-read-failed')); };
  });
}

async function writeIndexedProfile(profile) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(profile, PROFILE_KEY);
    transaction.oncomplete = () => { database.close(); resolve(); };
    transaction.onerror = () => { database.close(); reject(transaction.error || new Error('indexeddb-write-failed')); };
    transaction.onabort = () => { database.close(); reject(transaction.error || new Error('indexeddb-write-aborted')); };
  });
}

export async function loadProfile() {
  try {
    const saved = await readIndexedProfile();
    if (saved) return normalizeProfile(saved);
  } catch { /* localStorage fallback below */ }
  try {
    return normalizeProfile(JSON.parse(localStorage.getItem(FALLBACK_KEY) || '{}'));
  } catch {
    return normalizeProfile();
  }
}

export async function saveProfile(profile) {
  const clean = normalizeProfile(profile);
  try {
    await writeIndexedProfile(clean);
    try { localStorage.removeItem(FALLBACK_KEY); } catch { /* optional fallback cleanup */ }
  } catch {
    try { localStorage.setItem(FALLBACK_KEY, JSON.stringify(clean)); } catch { /* storage may be blocked */ }
  }
  return clean;
}

export async function uploadProfilePicture(deviceId, file) {
  if (!file || !/^image\/(?:png|jpeg|webp|gif)$/.test(file.type) || file.size > 2 * 1024 * 1024) {
    throw new Error('invalid-profile-picture');
  }
  const form = new FormData();
  form.append('file', file, file.name || 'profile-picture');
  const response = await fetch(`/api/profiles/${encodeURIComponent(deviceId)}/picture`, {
    method: 'POST',
    // v15.26: signed device proof once this device has a signing key
    // enrolled (the server only requires it then).
    headers: await deviceProofHeaders({ deviceId }),
    body: form
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.pictureUrl) throw new Error(result.error || 'profile-upload-failed');
  return result.pictureUrl;
}

export function renderProfileAvatar(element, pictureUrl, fallback) {
  if (!element) return;
  element.replaceChildren();
  const renderFallback = () => {
    const initials = document.createElement('span');
    initials.textContent = String(fallback || '?');
    element.replaceChildren(initials);
  };
  const url = String(pictureUrl || '');
  if (/^\/uploads\/profiles\/[A-Za-z0-9-]{8,64}\.(?:png|jpg|webp|gif)(?:\?v=\d+)?$/.test(url)) {
    const image = document.createElement('img');
    image.className = 'profile-avatar-image';
    image.alt = '';
    image.src = url;
    image.addEventListener('error', () => {
      renderFallback();
    }, { once: true });
    element.append(image);
    return;
  }
  renderFallback();
}