import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultDataDir, defaultUploadsDir, onVercel } from '../src/app.js';
import { sfuEnabledFromEnv } from '../src/sfu.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('vercel.json declares a single public app service with a catch-all rewrite', async () => {
  const config = JSON.parse(await readFile(path.join(ROOT, 'vercel.json'), 'utf8'));

  // Services mode: build/runtime keys belong inside the service, not top-level.
  for (const key of ['framework', 'buildCommand', 'installCommand', 'devCommand', 'outputDirectory', 'functions']) {
    assert.equal(config[key], undefined, `top-level ${key} must move into the service`);
  }

  assert.deepEqual(Object.keys(config.services), ['app'], 'PING OP stays in-process — no pingop service');
  const app = config.services.app;
  assert.equal(app.root, '.');
  assert.equal(app.framework, 'express');
  assert.equal(app.entrypoint, 'server.js');
  // Nothing calls another service (PING OP is imported by src/app.js), so no
  // binding is declared — a binding needs a real target service.
  assert.equal(app.bindings, undefined);
  // The function bundle must carry public/ for sendFile/express.static.
  assert.equal(app.functions['server.js'].includeFiles, 'public/**');

  assert.equal(config.rewrites.length, 1);
  assert.equal(config.rewrites[0].source, '/(.*)');
  assert.deepEqual(config.rewrites[0].destination, { service: 'app' });

  // Vercel's Express runtime expects a default-exported handler in this
  // preset location (the indirect server.listen() inside hush.start() is
  // not detectable by its builder); run directly, server.js still listens.
  // The preset also selects its entrypoint by scanning candidate files for
  // an `express` import, so server.js carries a side-effect import — without
  // it the builder picks src/app.js (which only exports the factory) and
  // requests fail with "Can't detect way to handle request". The app also
  // still imports PING OP in-process.
  const [serverJs, appJs] = await Promise.all([
    readFile(path.join(ROOT, 'server.js'), 'utf8'),
    readFile(path.join(ROOT, 'src', 'app.js'), 'utf8')
  ]);
  assert.match(serverJs, /import\s+['"]express['"]/, 'entrypoint imports express so the preset detector selects server.js');
  assert.match(serverJs, /createHushServer\(\)/, 'entrypoint builds the Hush server');
  assert.match(serverJs, /export default function handler/, 'entrypoint default-exports a handler for Vercel');
  assert.match(serverJs, /hush\.app\(req, res\)/, 'handler routes HTTP to the Express app');
  assert.match(serverJs, /socket\.io/, 'handler routes Socket.IO to the HTTP server');
  assert.match(serverJs, /if \(isMain\)[\s\S]*hush\.start\(\)/, 'run directly, the entrypoint still listens');
  assert.match(appJs, /PING OP\/src\/server/, 'PING OP remains an in-process import');
});

test('SFU is auto-disabled on Vercel but unchanged elsewhere', () => {
  assert.equal(sfuEnabledFromEnv({ VERCEL: '1' }), false);
  assert.equal(sfuEnabledFromEnv({ VERCEL: '1', HUSH_SFU: 'on' }), false, 'UDP workers cannot run on Vercel');
  assert.equal(sfuEnabledFromEnv({}), true);
  assert.equal(sfuEnabledFromEnv({ HUSH_SFU: 'off' }), false);
  assert.equal(sfuEnabledFromEnv({ VERCEL: '0' }), true, 'VERCEL=0 means local dev');
});

test('data/uploads default to /tmp on Vercel, repo dirs locally, env always wins', () => {
  assert.equal(onVercel({ VERCEL: '1' }), true);
  assert.equal(onVercel({}), false);
  assert.equal(onVercel({ VERCEL: '0' }), false);

  assert.equal(defaultDataDir({ VERCEL: '1' }), path.join(os.tmpdir(), 'hush-data'));
  assert.equal(defaultUploadsDir({ VERCEL: '1' }), path.join(os.tmpdir(), 'hush-uploads'));

  assert.equal(defaultDataDir({}), path.join(ROOT, 'data'));
  assert.equal(defaultUploadsDir({}), path.join(ROOT, 'uploads'));

  assert.equal(defaultDataDir({ VERCEL: '1', DATA_DIR: '/custom/data' }), '/custom/data');
  assert.equal(defaultUploadsDir({ VERCEL: '1', UPLOADS_DIR: '/custom/up' }), '/custom/up');
});
