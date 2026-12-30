import pg from 'pg';
import { config } from './config.ts';
import { logger } from './logger.ts';

// One pool of open connections, shared by every request.
// Note: pg returns BIGINT columns (ids, money) as strings.
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: config.PG_POOL_MAX,
  connectionTimeoutMillis: 5000, // wait at most 5 s for a free connection
  // Sent to Postgres for every connection. Postgres cancels a query that waits longer.
  lock_timeout: config.PG_LOCK_TIMEOUT_MS,
  statement_timeout: config.PG_STATEMENT_TIMEOUT_MS,
});

// Without this, a dropped idle connection would crash the app.
pool.on('error', (err) => logger.error({ event: 'db.pool_error', err }));
