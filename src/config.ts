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
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:', z.flattenError(parsed.error).fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
