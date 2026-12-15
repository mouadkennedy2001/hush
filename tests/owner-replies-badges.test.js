import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OWNER_BADGES,
  OWNER_DISPLAY_NAME,
  isOwnerName,
  normalizeOwnerName,
  ownerBadgesFor
} from '../src/owner-identity.js';
import { FeedbackStore } from '../src/feedback.js';
import { ServerManager } from '../src/servers.js';
import { ui } from '../public/js/i18n/ui.js';
import { staticAr } from '../public/js/i18n/static-ar.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VOTER_A = 'device-aaaa-1111';
const VOTER_B = 'device-bbbb-2222';

async function tempDir(label) {
  return mkdtemp(path.join(os.tmpdir(), `hush-${label}-`));
}

async function makeStore(dir) {
  const store = new FeedbackStore({
    dataDir: path.join(dir, 'data'),
    log: { warn() {}, error() {} }
  });
  await store.init();
  return store;
}

function suggestionBody(title, voterId) {
  return {
    title,
    details: 'A detailed explanation that is longer than ten characters.',
    author: 'Tester',
    voterId
  };
}

test('owner identity: name aliases match forgivingly, strangers get nothing', () => {
  assert.equal(OWNER_DISPLAY_NAME, 'mouad');
  assert.deepEqual([...OWNER_BADGES], ['admin', 'developer']);
  for (const name of ['mouad', 'Mouad', '  mouad  ', 'Ahmed Mouad', 'Zerouki Ahmed Mouad', 'احمد معاذ', 'زروقي احمد معاذ', 'أحمد معاذ', 'احمد معاذ']) {
    assert.equal(isOwnerName(name, {}), true, `expected owner match: ${name}`);
    assert.deepEqual(ownerBadgesFor({ name, env: {} }), ['admin', 'developer']);
  }
  for (const name of ['', 'Sam', 'mouad2', 'ahmed', 'معاذ', null, undefined]) {
    assert.equal(isOwnerName(name, {}), false, `expected no match: ${name}`);
    assert.deepEqual(ownerBadgesFor({ name: name || '', env: {} }), []);
  }
  assert.equal(normalizeOwnerName('  MOUAD\t'), 'mouad');
  assert.equal(normalizeOwnerName('أحمد'), 'احمد');
});

test('owner identity: device-id mode overrides names; extra aliases via env', () => {
  const deviceEnv = { HUSH_OWNER_DEVICE_IDS: 'dev-owner-1234, other-dev-99' };
  assert.deepEqual(ownerBadgesFor({ name: 'Sam', deviceId: 'dev-owner-1234', env: deviceEnv }), ['admin', 'developer']);
  // Name match is disabled in device mode, even for mouad.
  assert.deepEqual(ownerBadgesFor({ name: 'mouad', deviceId: 'someone-else-1', env: deviceEnv }), []);
  assert.deepEqual(ownerBadgesFor({ name: 'mouad', env: deviceEnv }), []);
  // Invalid ids in the env list are ignored (falls back to name mode when none valid).
  assert.deepEqual(ownerBadgesFor({ name: 'mouad', env: { HUSH_OWNER_DEVICE_IDS: 'x, !!' } }), ['admin', 'developer']);
  // Extra aliases.
  const aliasEnv = { HUSH_OWNER_NAMES: 'boss, الرئيس' };
  assert.deepEqual(ownerBadgesFor({ name: 'Boss', env: aliasEnv }), ['admin', 'developer']);
  assert.equal(isOwnerName('الرئيس', aliasEnv), true);
});

test('feedback replies: set/clear, forged author/badges ignored, status changes keep reply', async () => {
  const dir = await tempDir('owner-reply');
  const store = await makeStore(dir);
  try {
    const created = await store.createSuggestion(suggestionBody('Reply target idea', VOTER_A));
    const id = created.suggestion.id;
    assert.equal(created.suggestion.reply, null);

    // A forged author/badges payload must be ignored — the server fixes both.
    const set = await store.admin({
      trusted: true,
      action: 'set-reply',
      id,
      textEn: 'Thanks — planned for next release.',
      textAr: 'شكرًا — مخطط للإصدار القادم.',
      author: 'eve',
      badges: []
    });
    assert.equal(set.ok, true);
    assert.equal(set.suggestion.reply.author, 'mouad');
    assert.deepEqual(set.suggestion.reply.badges, ['admin', 'developer']);
    assert.equal(set.suggestion.reply.textAr, 'شكرًا — مخطط للإصدار القادم.');

    // Public list carries the same fixed identity, no private fields.
    const listed = store.list({}).suggestions.find((item) => item.id === id);
    assert.equal(listed.reply.author, 'mouad');
    assert.deepEqual(listed.reply.badges, ['admin', 'developer']);
    assert.equal(Object.hasOwn(listed, 'votes'), false);
    assert.equal(Object.hasOwn(listed, 'authorVoterId'), false);

    // Approving the suggestion keeps the reply visible.
    const approved = await store.admin({ trusted: true, action: 'approve-suggestion', id });
    assert.equal(approved.suggestion.status, 'approved');
    assert.equal(approved.suggestion.reply.textEn, 'Thanks — planned for next release.');

    // One-language reply: the other language stays empty (reader falls back).
    const arabicOnly = await store.admin({
      trusted: true, action: 'set-reply', id, textEn: '', textAr: 'رد بالعربية فقط'
    });
    assert.equal(arabicOnly.suggestion.reply.textEn, '');
    assert.equal(arabicOnly.suggestion.reply.textAr, 'رد بالعربية فقط');

    // Empty reply is rejected.
    const empty = await store.admin({ trusted: true, action: 'set-reply', id, textEn: '  ', textAr: '' });
    assert.equal(empty.error, 'reply-empty');
    assert.equal(empty.status, 400);

    // Clearing works and reports whether something was cleared.
    const cleared = await store.admin({ trusted: true, action: 'clear-reply', id });
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.suggestion.reply, null);
    const clearedAgain = await store.admin({ trusted: true, action: 'clear-reply', id });
    assert.equal(clearedAgain.cleared, false);

    // Stats count replies.
    await store.admin({ trusted: true, action: 'set-reply', id, textEn: 'hi', textAr: '' });
    assert.equal(store.getStats().replies, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('feedback replies: only trusted admin calls may set them', async () => {
  const dir = await tempDir('owner-reply-auth');
  const store = await makeStore(dir);
  try {
    const created = await store.createSuggestion(suggestionBody('Guarded reply idea', VOTER_A));
    const id = created.suggestion.id;

    // No trusted flag and no admin token configured on this store.
    const anon = await store.admin({ action: 'set-reply', id, textEn: 'forged', textAr: '' });
    assert.equal(anon.error, 'admin-disabled');

    const report = await store.createReport(suggestionBody('Guarded bug report', VOTER_B));
    assert.equal(report.report.reply, null);
    const fixed = await store.admin({
      trusted: true, action: 'fix-report', id: report.report.id
    });
    assert.equal(fixed.report.status, 'fixed');

    const replied = await store.admin({
      trusted: true, action: 'set-reply', id: report.report.id, textEn: 'Fixed in 15.17', textAr: 'تم الإصلاح'
    });
    assert.equal(replied.report.reply.author, 'mouad');
    assert.deepEqual(replied.report.reply.badges, ['admin', 'developer']);

    // The reply survives reopening the report too.
    await store.admin({ trusted: true, action: 'reopen-report', id: report.report.id });
    const listed = store.list({}).reports.find((item) => item.id === report.report.id);
    assert.equal(listed.reply.textEn, 'Fixed in 15.17');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('feedback replies persist across reload; delete → trash → restore keeps votes and reply', async () => {
  const dir = await tempDir('owner-reply-persist');
  let store = await makeStore(dir);
  try {
    const created = await store.createSuggestion(suggestionBody('Disposable idea', VOTER_A));
    const id = created.suggestion.id;
    await store.vote({ id, voterId: VOTER_B });
    await store.admin({ trusted: true, action: 'set-reply', id, textEn: 'Noted.', textAr: 'تمت الإضافة.' });

    store = await makeStore(dir);
    let listed = store.list({}).suggestions.find((item) => item.id === id);
    assert.equal(listed.voteCount, 2);
    assert.equal(listed.reply.textEn, 'Noted.');

    const removed = await store.admin({ trusted: true, action: 'delete-suggestion', id });
    assert.equal(removed.ok, true);
    assert.equal(store.list({}).suggestions.some((item) => item.id === id), false);
    assert.equal(store.getStats().trash, 1);

    const restored = await store.admin({ trusted: true, action: 'restore-suggestion', id });
    assert.equal(restored.ok, true);
    listed = store.list({}).suggestions.find((item) => item.id === id);
    assert.equal(listed.voteCount, 2, 'votes survive delete/restore');
    assert.equal(listed.reply.textAr, 'تمت الإضافة.');

    // Restoring twice is a clean conflict, and unknown ids are 404.
    const twice = await store.admin({ trusted: true, action: 'restore-suggestion', id });
    assert.equal(twice.error, 'already-exists');
    const missing = await store.admin({ trusted: true, action: 'restore-suggestion', id: 'fb_000000000000' });
    assert.equal(missing.error, 'not-found');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('server summaries carry server-computed owner badges only for mouad', async () => {
  const dir = await tempDir('owner-server');
  const managers = new ServerManager({ dataDir: path.join(dir, 'data') });
  await managers.init();
  try {
    const mouadServer = await managers.create({
      name: 'Mouad HQ',
      ownerName: 'mouad',
      ownerDeviceId: 'device-owner-1'
    });
    const summary = managers.publicSummary(mouadServer, 'device-owner-1');
    assert.deepEqual(summary.ownerBadges, ['admin', 'developer']);
    const ownerMember = summary.members.find((member) => member.isOwner);
    assert.deepEqual(ownerMember.badges, ['admin', 'developer']);

    const broadcast = managers.broadcastSummary(mouadServer);
    assert.deepEqual(broadcast.ownerBadges, ['admin', 'developer']);
    assert.deepEqual(broadcast.members.find((member) => member.isOwner).badges, ['admin', 'developer']);

    const samServer = await managers.create({
      name: 'Sam HQ',
      ownerName: 'Sam',
      ownerDeviceId: 'device-sam-0001'
    });
    const samSummary = managers.publicSummary(samServer, 'device-sam-0001');
    assert.deepEqual(samSummary.ownerBadges, []);
    assert.deepEqual(samSummary.members.find((member) => member.isOwner).badges, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('i18n: owner badge + reply keys exist in both languages; designer/server static gaps filled', () => {
  for (const key of ['owner.adminBadge', 'owner.developerBadge', 'feedback.ownerReply']) {
    assert.ok(Array.isArray(ui[key]), `missing ui key ${key}`);
    assert.ok(ui[key][0] && ui[key][1], `empty translation for ${key}`);
  }
  assert.equal(ui['owner.adminBadge'][1], 'أدمن');
  assert.equal(ui['owner.developerBadge'][1], 'مطوّر');

  for (const key of [
    'Design type', 'Publish to the Store', 'Live preview', 'Pick emojis',
    'Loading profile…', 'Server settings', 'Save settings', 'Encryption key',
    'Your server is permanent and includes a text and a voice channel with saved chat.',
    'Noise filter strength', 'Voice effects'
  ]) {
    assert.ok(staticAr[key], `missing staticAr entry: ${key}`);
  }
});

test('client wiring: badges, reply rendering, admin quicknav/bulk/undo hooks ship', async () => {
  const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
  const [baseCss, feedbackCss, adminCss, adminHtml, adminJs, feedbackJs, ownerBadges, roomJs, serverJs, profileJs, profileHtml] =
    await Promise.all([
      read('public/css/base.css'),
      read('public/css/feedback.css'),
      read('public/css/admin.css'),
      read('public/admin.html'),
      read('public/js/admin.js'),
      read('public/js/feedback.js'),
      read('public/js/owner-badges.js'),
      read('public/js/room.js'),
      read('public/js/server.js'),
      read('public/js/profile-page.js'),
      read('public/profile.html')
    ]);

  assert.match(baseCss, /\.owner-badge--admin/);
  assert.match(baseCss, /\.owner-badge--developer/);
  assert.match(feedbackCss, /\.fb-reply/);
  assert.match(feedbackJs, /renderReply/);
  assert.match(feedbackJs, /appendOwnerBadges/);
  assert.match(ownerBadges, /badgesForPerson/);
  assert.match(ownerBadges, /owner-badge--/);

  assert.match(roomJs, /appendOwnerBadges\(nameRow, participant\)/);
  assert.match(serverJs, /appendOwnerBadges\(nameRow, member\)/);
  assert.match(profileHtml, /id="profile-badges"/);
  assert.match(profileJs, /appendOwnerBadges\(els\.badges, profile\)/);

  assert.match(adminHtml, /id="admin-quicknav"/);
  assert.match(adminHtml, /id="admin-identity-badges"/);
  assert.match(adminHtml, /data-quicknav="section-feedback"/);
  assert.match(adminHtml, /id="feedback-status-filter"/);
  assert.match(adminHtml, /id="feedback-reply-filter"/);
  assert.match(adminHtml, /id="admin-undo-toast"/);
  assert.match(adminCss, /\.admin-quicknav/);
  assert.match(adminCss, /\.admin-reply-form/);
  assert.match(adminCss, /\.admin-undo-toast/);
  assert.match(adminJs, /set-reply/);
  assert.match(adminJs, /restore-suggestion/);
  assert.match(adminJs, /runBulkFeedback/);
  // Admin STRINGS carry the new keys in both dictionaries.
  assert.ok((adminJs.match(/ownerBadgeAdmin:/g) || []).length >= 2);
  assert.ok((adminJs.match(/replySave:/g) || []).length >= 2);
});

test('qa follow-ups: localized initial titles, reply form survives auto-refresh, mobile feedback list cannot shrink', async () => {
  const read = (rel) => readFile(path.join(ROOT, rel), 'utf8');
  const [storeJs, designerJs, profileJs, adminJs, feedbackCss] = await Promise.all([
    read('public/js/store.js'),
    read('public/js/designer.js'),
    read('public/js/profile-page.js'),
    read('public/js/admin.js'),
    read('public/css/feedback.css')
  ]);
  // Titles must be localized on first load, not only after a language switch.
  assert.match(storeJs, /document\.title = t\('meta\.storeTitle'\);[\s\S]*?onLanguageChange/);
  assert.match(designerJs, /document\.title = t\('meta\.designerTitle'\);/);
  assert.match(profileJs, /document\.title = t\('meta\.profileFallbackTitle'\);/);
  assert.ok((adminJs.match(/pageTitle:/g) || []).length >= 2);
  assert.match(adminJs, /document\.title = t\('pageTitle'\)/);
  // The 30s auto-refresh must not close a reply form the owner is filling in.
  assert.match(adminJs, /openReplyId === item\.id\) form\.hidden = false/);
  assert.match(adminJs, /active\.closest\('\.admin-reply-form'\)/);
  assert.match(adminJs, /replyDrafts\[item\.id\]/);
  // Tall feedback cards (with a reply) must not shrink and overlap the form on small screens.
  assert.match(feedbackCss, /\.feedback-list\s*\{[^}]*flex:\s*none/);
});
