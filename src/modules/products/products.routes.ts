import { Router } from 'express';
import type { Pool } from 'pg';

export function productsRouter(pool: Pool): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const { rows } = await pool.query<{ sku: string; name: string; price_cents: number; currency: string }>(
      'SELECT sku, name, price_cents, currency FROM products WHERE active ORDER BY sku',
    );
    res.json(rows.map((row) => ({ sku: row.sku, name: row.name, priceCents: row.price_cents, currency: row.currency })));
  });

  return router;
}
