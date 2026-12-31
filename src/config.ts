import { z } from 'zod';

// All settings come from environment variables (.env in development).
// If anything is wrong, the app stops here instead of failing later.
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().startsWith('postgres'),
  PG_POOL_MAX: z.coerce.number().int().min(1).default(10),
  // Max wait for a row lock / for one statement, in ms. 0 = wait forever (Postgres default).
  PG_LOCK_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  PG_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),

  // Phase 6: who decides bids. single = one Postgres statement, redis = Lua script in Redis.
  BID_IMPL: z.enum(['single', 'redis']).default('single'),
  REDIS_STATE_URL: z.string().startsWith('redis').default('redis://127.0.0.1:6380'),
  // Flusher: how many bids it saves to Postgres in one go.
  FLUSH_BATCH: z.coerce.number().int().min(1).max(5000).default(500),
  // If more bids than this are waiting in the stream, new bids get 503.
  BACKLOG_MAX: z.coerce.number().int().min(1).default(100000),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:', z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
