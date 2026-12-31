import { readFileSync } from 'node:fs';
import { Redis, type Result } from 'ioredis';
import { config } from './config.ts';
import { logger } from './logger.ts';

// One connection to redis-state, shared by every request (like the pg pool in db.ts).
// Redis runs one command at a time, so one connection is enough: ioredis sends
// commands from many requests down it one after another without waiting.
export const redis = new Redis(config.REDIS_STATE_URL, {
  // Fail fast: if Redis is not connected, a command errors at once instead of
  // waiting in a queue. The bid route then answers 503 quickly.
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  // Commands from many requests made in the same moment are sent to Redis in one
  // network write instead of one write each. Less CPU for Node and for Redis.
  enableAutoPipelining: true,
});

// ioredis keeps reconnecting by itself. Without this listener an error would crash the app.
redis.on('error', (err) => logger.error({ event: 'redis.error', err: err.message }));
redis.on('ready', () => logger.info({ event: 'redis.ready' }));

// ---------- Lua scripts ----------
// Read once at startup. ioredis sends each script to Redis once, then calls it by its
// hash (EVALSHA), so the script text is not sent with every bid.
// Paths are relative to the project folder, so this works for src/ and for dist/.

redis.defineCommand('bid', { numberOfKeys: 2, lua: readFileSync('src/bid.lua', 'utf8') });
redis.defineCommand('loadAuction', { numberOfKeys: 1, lua: readFileSync('src/load.lua', 'utf8') });

// Tell TypeScript about the two new commands.
declare module 'ioredis' {
  interface RedisCommander<Context> {
    // Returns ['OK', seq] | ['TOO_LOW', minimum] | ['NOT_LOADED'] | ['CLOSED'] | ['OWN_AUCTION'] | ['BACKLOG_FULL']
    bid(
      auctionKey: string, streamKey: string,
      auctionId: string, bidderId: string, amount: string, backlogMax: string,
    ): Result<[string, number?], Context>;
    // Returns 1 if loaded, 0 if the auction was already in Redis.
    loadAuction(
      auctionKey: string,
      status: string, seller: string, start: string, price: string, bidder: string, seq: string, ends: string,
    ): Result<number, Context>;
  }
}
