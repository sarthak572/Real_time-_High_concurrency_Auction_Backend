import { app } from './app.ts';
import { config } from './config.ts';
import { pool } from './db.ts';

await app.listen({ host: '127.0.0.1', port: config.PORT });

// Graceful shutdown (Ctrl+C):
// 1. app.close() stops taking new requests and waits for the current ones.
// 2. Only then close the pool, because those requests still need it.
async function shutdown() {
  app.log.info({ event: 'server.stopping' });
  setTimeout(() => process.exit(1), 10_000).unref(); // give up after 10 s
  await app.close();
  await pool.end();
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
