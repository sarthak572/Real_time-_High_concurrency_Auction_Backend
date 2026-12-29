import { readdirSync, readFileSync } from 'node:fs';
import { pool } from './db.ts';

// Applies each migrations/NNN_name.sql file once, in order.
// schema_migrations remembers which ones already ran.
const dir = new URL('../migrations/', import.meta.url);

await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);

const { rows } = await pool.query<{ name: string }>('SELECT name FROM schema_migrations');
const applied = new Set(rows.map((r) => r.name));

for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  if (applied.has(file)) continue;

  const sql = readFileSync(new URL(file, dir), 'utf8');
  const client = await pool.connect();
  try {
    // A transaction, so a half-applied migration is rolled back.
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
    await client.query('COMMIT');
    console.log('applied', file);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

console.log('migrations up to date');
await pool.end();
