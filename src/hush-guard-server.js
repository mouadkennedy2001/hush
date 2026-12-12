import net from 'node:net';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { once } from 'node:events';

const DEFAULT_CLAMD_HOST = '127.0.0.1';
const DEFAULT_CLAMD_PORT = 3310;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_STREAM_BYTES = 120 * 1024 * 1024;

function writeSocket(socket, buffer) {
  return socket.write(buffer) ? Promise.resolve() : once(socket, 'drain').then(() => undefined);
}

async function scanReadable(readable, { host, port, timeoutMs, maxBytes }) {
  const socket = net.createConnection({ host, port });
  try {
    await once(socket, 'connect');
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('clamd-timeout')));

    let response = Buffer.alloc(0);
    let resolveReply;
    let rejectReply;
    const reply = new Promise((resolve, reject) => {
      resolveReply = resolve;
      rejectReply = reject;
    });
    reply.catch(() => {});
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      if (response.length > 4096) socket.destroy(new Error('clamd-reply-too-large'));
    });
    socket.once('error', rejectReply);
    socket.once('end', () => {
      resolveReply(response.toString('utf8').split('\0').map((record) => record.trim()).filter(Boolean));
    });
    socket.once('close', () => rejectReply(new Error('clamd-closed-without-result')));

    await writeSocket(socket, Buffer.from('zINSTREAM\0'));
    let bytesSent = 0;
    for await (const chunk of readable) {
      bytesSent += chunk.length;
      if (bytesSent > maxBytes) throw new Error('clamd-stream-limit');
      const size = Buffer.allocUnsafe(4);
      size.writeUInt32BE(chunk.length, 0);
      await writeSocket(socket, size);
      await writeSocket(socket, chunk);
    }
    await writeSocket(socket, Buffer.alloc(4));
    socket.end();

    const results = await reply;
    const infected = results.map((result) => result.match(/:\s*(.*?)\s+FOUND$/i)).find(Boolean);
    if (infected) return { status: 'infected', signature: infected[1] };
    if (results.length && results.every((result) => /:\s*OK$/i.test(result))) return { status: 'clean' };
    throw new Error(`clamd-invalid-result:${results.join('; ').slice(0, 120)}`);
  } finally {
    readable.destroy?.();
    socket.destroy();
  }
}

export function createClamdScanner({
  host = process.env.HUSH_GUARD_CLAMD_HOST || DEFAULT_CLAMD_HOST,
  port = Number(process.env.HUSH_GUARD_CLAMD_PORT) || DEFAULT_CLAMD_PORT,
  timeoutMs = Number(process.env.HUSH_GUARD_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
  maxBytes = Number(process.env.HUSH_GUARD_MAX_SCAN_BYTES) || DEFAULT_MAX_STREAM_BYTES
} = {}) {
  const options = { host, port, timeoutMs, maxBytes };
  return {
    scanFile(filePath) {
      return scanReadable(createReadStream(filePath), options);
    },
    scanBuffer(buffer) {
      return scanReadable(Readable.from([buffer]), options);
    }
  };
}

export function createHushGuard({
  mode = process.env.HUSH_GUARD_MODE || (process.env.HUSH_GUARD_CLAMD_HOST ? 'enforce' : 'off'),
  scanner = createClamdScanner(),
  log = console
} = {}) {
  if (!['off', 'enforce'].includes(mode)) throw new Error('invalid-hush-guard-mode');

  // v15.2 counters: shown by /guard and GET /api/health so operators can see
  // whether enforcement is actually doing work (and how much it blocked).
  const counters = {
    inspected: 0,
    clean: 0,
    blocked: 0,
    skipped: 0,
    unavailable: 0,
    disabled: 0
  };

  async function inspect(scan, { route = 'upload', encrypted = false } = {}) {
    if (mode === 'off') {
      counters.disabled += 1;
      return { status: 'disabled' };
    }
    counters.inspected += 1;
    if (encrypted) {
      counters.skipped += 1;
      log.info?.(`Hush Guard skipped encrypted upload (${route})`);
      return { status: 'skipped-encrypted' };
    }
    try {
      const result = await scan();
      if (result?.status === 'clean') {
        counters.clean += 1;
        return result;
      }
      if (result?.status === 'infected') {
        counters.blocked += 1;
        log.warn?.(`Hush Guard blocked infected upload (${route}): ${result.signature || 'unknown-signature'}`);
        return result;
      }
      throw new Error('clamd-invalid-result');
    } catch (error) {
      counters.unavailable += 1;
      log.error?.(`Hush Guard scanner unavailable (${route}): ${error.message}`);
      return { status: 'unavailable' };
    }
  }

  function stats() {
    return {
      mode,
      ...counters,
      scanned: counters.inspected,
      blocked: counters.blocked,
      skipped: counters.skipped
    };
  }

  return {
    mode,
    stats,
    inspectFile(filePath, options) {
      return inspect(() => scanner.scanFile(filePath), options);
    },
    inspectBuffer(buffer, options) {
      return inspect(() => scanner.scanBuffer(buffer), options);
    }
  };
}