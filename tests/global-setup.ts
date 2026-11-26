import { createPool } from '../src/db/pool';
import { runMigrations } from '../src/db/migrate';

/** Runs once before all test files: bring the test database schema up to date. */
export default async function globalSetup(): Promise<void> {
  require('./env');
  const url = process.env.TEST_DATABASE_URL!;
  // Guard: tests TRUNCATE tables, so never point them at a non-test database.
  if (!new URL(url).pathname.endsWith('_test')) {
    throw new Error(`Refusing to run tests against "${url}". The database name must end with "_test".`);
  }
  const pool = createPool(url);
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
