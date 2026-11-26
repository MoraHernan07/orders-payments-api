import { Router } from 'express';
import type { Pool } from 'pg';

/** Used by Docker, load balancers and humans to ask "is the API alive and can it reach the DB?". */
export function healthRouter(pool: Pool): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', database: 'up' });
    } catch {
      res.status(503).json({ status: 'degraded', database: 'down' });
    }
  });

  return router;
}
