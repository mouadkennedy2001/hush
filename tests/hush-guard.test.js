import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHushServer } from '../src/app.js';
import { createClamdScanner, createHushGuard } from '../src/hush-guard-server.js';

function fakeClamd(reply) {
  const server = net.createServer((socket) => {
    let request = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      request = Buffer.concat([request, chunk]);
      const commandEnd = request.indexOf(0);
      if (commandEnd < 0) return;
      let offset = commandEnd + 1;
      while (offset + 4 <= request.length) {
        const size = request.readUInt32BE(offset);
        offset += 4;
        if (size === 0) {
          socket.end(`${reply}\0`);
          return;
        }
        if (offset + size > request.length) return;
        offset += size;
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

test('ClamAV INSTREAM adapter reports clean and infected signatures', async (t) => {
  const clean = await fakeClamd('stream: OK');
  const infected = await fakeClamd('stream: Eicar-Test-Signature FOUND');
  t.after(() => {
    clean.server.close();
    infected.server.close();
  });

  const sample = Buffer.from('safe test payload');
  assert.deepEqual(await createClamdScanner({ port: clean.port }).scanBuffer(sample), { status: 'clean' });
  assert.deepEqual(await createClamdScanner({ port: infected.port }).scanBuffer(sample), {
    status: 'infected', signature: 'Eicar-Test-Signature'
  });
});

test('Hush Guard fails closed on scanner errors and records encrypted skips', async () => {
  const errors = [];
  const guard = createHushGuard({
    mode: 'enforce',
    scanner: { scanFile: async () => { throw new Error('connection-refused'); }, scanBuffer: async () => ({ status: 'clean' }) },
    log: { error: (message) => errors.push(message), info: (message) => errors.push(message) }
  });

  assert.deepEqual(await guard.inspectFile('not-read.bin'), { status: 'unavailable' });
  assert.equal((await guard.inspectFile('ciphertext.bin', { encrypted: true })).status, 'skipped-encrypted');
  assert.equal(errors.length, 2);
});

test('room uploads are rejected and temp files removed when Hush Guard blocks or cannot scan', async (t) => {
  for (const { scanResult, status, errorCode } of [
    { scanResult: { status: 'infected', signature: 'Eicar-Test-Signature' }, status: 422, errorCode: 'hush-guard-blocked' },
    { scanResult: new Error('connection-refused'), status: 503, errorCode: 'hush-guard-unavailable' },
    { scanResult: { status: 'clean' }, status: 201, errorCode: null }
  ]) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'hush-guard-route-'));
    const uploadsDir = path.join(root, 'uploads');
    const hush = await createHushServer({
      dataDir: path.join(root, 'data'),
      uploadsDir,
      hushGuardMode: 'enforce',
      hushGuardScanner: {
        async scanFile() { if (scanResult instanceof Error) throw scanResult; return scanResult; },
        async scanBuffer() { if (scanResult instanceof Error) throw scanResult; return scanResult; }
      },
      log: { warn() {}, error() {}, info() {} }
    });
    const address = await hush.start(0, '127.0.0.1');
    const roomCode = await hush.rooms.generateUniqueCode();
    await hush.rooms.getOrCreate(roomCode);
    const form = new FormData();
    form.append('file', new Blob(['plain text payload'], { type: 'text/plain' }), 'note.txt');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/rooms/${roomCode}/upload`, {
      method: 'POST', body: form
    });
    assert.equal(response.status, status);
    const body = await response.json();
    const files = await readdir(path.join(uploadsDir, roomCode));
    if (errorCode) {
      assert.equal(body.error, errorCode);
      assert.deepEqual(files, [], 'blocked temporary file was deleted');
    } else {
      assert.match(body.url, new RegExp(`^/uploads/${roomCode}/`));
      assert.equal(files.length, 1, 'clean file is available after scanning');
    }
    await hush.stop();
    await rm(root, { recursive: true, force: true });
  }
});