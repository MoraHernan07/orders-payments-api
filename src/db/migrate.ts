import fs from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { createPool } from './pool';
import { withTransaction } from './transaction';
import { loadDotEnv } from '../config/env';

/** Works from both src/db (tsx) and dist/db (compiled). */
export const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

/**
 * Applies every .sql file in name order that has not been applied yet.
 * Each file runs in its own transaction together with its bookkeeping row.
 */
export async function runMigrations(pool: Pool, dir = MIGRATIONS_DIR): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);

  const files = (await fs.readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  const { rows } = await pool.query<{ filename: string }>('SELECT filename FROM schema_migrations');
  const alreadyApplied = new Set(rows.map((row) => row.filename));

  const applied: string[] = [];
  for (const file of files) {
    if (alreadyApplied.has(file)) continue;
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
    });
    applied.push(file);
  }
  return applied;
}

async function main() {
  loadDotEnv();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = createPool(url);
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
