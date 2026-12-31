import { app } from './app.ts';
import { config } from './config.ts';
import { pool } from './db.ts';
import { redis } from './redis.ts';

await app.listen({ host: '127.0.0.1', port: config.PORT });

// Graceful shutdown (Ctrl+C):
// 1. app.close() stops taking new requests and waits for the current ones.
// 2. Only then close the pool and Redis, because those requests still need them.
async function shutdown() {
  app.log.info({ event: 'server.stopping' });
  setTimeout(() => process.exit(1), 10_000).unref(); // give up after 10 s
  await app.close();
  await pool.end();
  // quit() waits for commands already sent. If Redis is down it fails, so just drop the connection.
  await redis.quit().catch(() => redis.disconnect());
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
