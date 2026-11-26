import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { Queryable } from '../../db/pool';
import { withTransaction } from '../../db/transaction';
import { orderStateMachine } from '../../domain/state-machine';
import { AppError, notFound } from '../../http/errors';
import { logger } from '../../config/logger';
import type { CreateOrderInput } from './orders.schemas';
import { toOrderView, type OrderItemRow, type OrderRow, type OrderView, type PaymentRow } from './orders.views';

interface ProductRow {
  sku: string;
  price_cents: number;
  currency: string;
}

export class OrderService {
  constructor(private readonly pool: Pool) {}

  /**
   * Creates an order exactly once per Idempotency-Key.
   * Same key + same body  -> returns the original order (replayed = true).
   * Same key + other body -> 409, because that is almost certainly a client bug.
   */
  async createOrder(input: CreateOrderInput, idempotencyKey: string): Promise<{ order: OrderView; replayed: boolean }> {
    const requestHash = hashRequest(input);

    const existing = await this.findByIdempotencyKey(idempotencyKey);
    if (existing) return this.replay(existing, requestHash);

    const createdId = await withTransaction(this.pool, async (client) => {
      const skus = input.items.map((item) => item.sku);
      const { rows: products } = await client.query<ProductRow>(
        'SELECT sku, price_cents, currency FROM products WHERE sku = ANY($1::text[]) AND active',
        [skus],
      );
      const bySku = new Map(products.map((product) => [product.sku, product]));

      const missing = skus.filter((sku) => !bySku.has(sku));
      if (missing.length > 0) {
        throw new AppError(422, 'UNKNOWN_SKU', `Unknown or inactive SKU(s): ${missing.join(', ')}`);
      }
      const currencies = new Set(products.map((product) => product.currency));
      if (currencies.size > 1) {
        throw new AppError(422, 'MIXED_CURRENCIES', 'All items in an order must use the same currency');
      }

      // The total is always computed on the server from catalog prices.
      const totalCents = input.items.reduce((sum, item) => sum + bySku.get(item.sku)!.price_cents * item.quantity, 0);
      const [currency] = currencies;

      // ON CONFLICT handles the race where two identical requests arrive at the same time.
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO orders (customer_email, total_cents, currency, idempotency_key, request_hash)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [input.customerEmail, totalCents, currency, idempotencyKey, requestHash],
      );
      if (inserted.rowCount === 0) return null;

      const orderId = inserted.rows[0].id;
      await client.query(
        `INSERT INTO order_items (order_id, sku, quantity, unit_price_cents)
         SELECT $1, sku, quantity, unit_price_cents
         FROM unnest($2::text[], $3::int[], $4::int[]) AS item(sku, quantity, unit_price_cents)`,
        [
          orderId,
          input.items.map((item) => item.sku),
          input.items.map((item) => item.quantity),
          input.items.map((item) => bySku.get(item.sku)!.price_cents),
        ],
      );
      return orderId;
    });

    if (createdId === null) {
      const winner = await this.findByIdempotencyKey(idempotencyKey);
      if (!winner) throw new Error('Idempotency conflict without an existing order');
      return this.replay(winner, requestHash);
    }

    logger.info('order_created', { orderId: createdId });
    return { order: await this.getOrder(createdId), replayed: false };
  }

  async getOrder(orderId: string, db: Queryable = this.pool): Promise<OrderView> {
    const { rows } = await db.query<OrderRow>(
      `SELECT id, customer_email, status, total_cents, currency, created_at, updated_at
       FROM orders WHERE id = $1`,
      [orderId],
    );
    if (rows.length === 0) throw notFound('Order');

    const items = await db.query<OrderItemRow>(
      `SELECT oi.sku, p.name, oi.quantity, oi.unit_price_cents
       FROM order_items oi JOIN products p ON p.sku = oi.sku
       WHERE oi.order_id = $1 ORDER BY oi.id`,
      [orderId],
    );
    const payments = await db.query<PaymentRow>(
      'SELECT * FROM payments WHERE order_id = $1 ORDER BY created_at, id',
      [orderId],
    );
    return toOrderView(rows[0], items.rows, payments.rows);
  }

  /** Only a pending order with no payment in flight can be cancelled. */
  async cancelOrder(orderId: string): Promise<OrderView> {
    await withTransaction(this.pool, async (client) => {
      const { rows } = await client.query<Pick<OrderRow, 'status'>>(
        'SELECT status FROM orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );
      if (rows.length === 0) throw notFound('Order');
      orderStateMachine.assert(rows[0].status, 'cancelled');

      const inFlight = await client.query(
        "SELECT 1 FROM payments WHERE order_id = $1 AND status = 'pending'",
        [orderId],
      );
      if (inFlight.rowCount) {
        throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment is being processed; wait for its result before cancelling');
      }
      await client.query("UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1", [orderId]);
    });
    logger.info('order_cancelled', { orderId });
    return this.getOrder(orderId);
  }

  private async findByIdempotencyKey(key: string) {
    const { rows } = await this.pool.query<{ id: string; request_hash: string }>(
      'SELECT id, request_hash FROM orders WHERE idempotency_key = $1',
      [key],
    );
    return rows[0] ?? null;
  }

  private async replay(existing: { id: string; request_hash: string }, requestHash: string) {
    if (existing.request_hash !== requestHash) {
      throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
    }
    return { order: await this.getOrder(existing.id), replayed: true };
  }
}

/** Stable hash: item order does not change the meaning, so items are sorted first. */
export function hashRequest(input: CreateOrderInput): string {
  const canonical = {
    customerEmail: input.customerEmail,
    items: [...input.items].sort((a, b) => a.sku.localeCompare(b.sku)).map(({ sku, quantity }) => ({ sku, quantity })),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
