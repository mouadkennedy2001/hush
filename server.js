import dotenv from 'dotenv';
// Vercel's Express preset chooses its entrypoint by scanning candidate files
// (app/index/server, incl. src/*) for an `express` import. This side-effect
// import makes it choose this file — which default-exports the handler
// below — instead of src/app.js, which only exports the factory.
import 'express';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHushServer } from './src/app.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
for (const file of ['.env.local', '.env']) {
  const { error } = dotenv.config({ path: path.join(ROOT, file), quiet: true });
  if (error && error.code !== 'ENOENT') throw error;
}

const hush = await createHushServer();

// Dual-mode entrypoint:
// - Run directly (`node server.js` / `npm start`): listen forever, as before.
// - Imported by Vercel's Express runtime (services mode, see vercel.json):
//   the builder looks for a default-exported handler in this preset
//   location; the indirect `server.listen()` inside hush.start() is not
//   detectable from here, so we export the handler explicitly. Socket.IO
//   requests are routed to the underlying HTTP server (where the engine
//   is attached); everything else goes to the Express app.
const isMain = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

export default function handler(req, res) {
  const url = req.url || '';
  if (url === '/socket.io' || url.startsWith('/socket.io/') || url.startsWith('/socket.io?')) {
    hush.server.emit('request', req, res);
    return;
  }
  return hush.app(req, res);
}

if (isMain) {
  // Not awaited at the top level: Vercel's builder stubs Server.listen()
  // while importing this module and never emits 'listening', so awaiting
  // startup here would deadlock the import. When run directly the
  // listening server keeps the process alive and .then() logs the address.
  hush.start().then((address) => {
    const host = !address.address || address.address === '0.0.0.0' ? 'localhost' : address.address;
    console.log(`\n  Hush is running at http://${host}:${address.port}\n`);
    console.log('  Text, voice, video, and screen sharing in one room.');
    console.log('  Press Ctrl+C to stop.\n');
  }).catch((error) => {
    console.error('Could not start Hush:', error);
    process.exit(1);
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received, closing rooms…`);
    try {
      await hush.stop();
      process.exit(0);
    } catch (error) {
      console.error('Shutdown failed:', error);
      process.exit(1);
    }
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // A23: unhandled rejections must not silently vanish — log them so a bad
  // socket handler surfaces in production instead of corrupting state quietly.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection (logged, process keeps running):', reason);
  });
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error);
  });
}
