import { Pool, type PoolClient } from 'pg';

/** Anything that can run a query: the pool, or a client inside a transaction. */
export type Queryable = Pool | PoolClient;

export function createPool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 10 });
}
