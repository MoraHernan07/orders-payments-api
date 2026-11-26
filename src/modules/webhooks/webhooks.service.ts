import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/transaction';
import {
  orderStateMachine,
  paymentStateMachine,
  type OrderStatus,
  type PaymentStatus,
} from '../../domain/state-machine';
import { logger } from '../../config/logger';
import { PROVIDER_EVENT_TYPES, type ProviderEventType } from '../../providers/payment-provider';

/** Never trust an external payload's shape: validate it like any user input. */
const ProviderEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.enum(PROVIDER_EVENT_TYPES),
  created: z.number().int(),
  data: z.object({
    provider_payment_id: z.string().min(1),
    reference: z.uuid(),
    amount_cents: z.number().int().positive(),
    currency: z.string().length(3),
    failure_reason: z.string().optional(),
  }),
});
type ValidEvent = z.infer<typeof ProviderEventSchema>;

/** What each event is allowed to change, and from which state. */
const EVENT_RULES: Record<
  ProviderEventType,
  { payment: { from: PaymentStatus; to: PaymentStatus }; order?: { from: OrderStatus; to: OrderStatus } }
> = {
  'payment.succeeded': { payment: { from: 'pending', to: 'succeeded' }, order: { from: 'pending', to: 'paid' } },
  'payment.failed': { payment: { from: 'pending', to: 'failed' } },
  'refund.succeeded': { payment: { from: 'refund_pending', to: 'refunded' }, order: { from: 'paid', to: 'refunded' } },
  'refund.failed': { payment: { from: 'refund_pending', to: 'succeeded' } },
};

export type WebhookResult =
  | { status: 'duplicate'; eventId: string }
  | { status: 'processed'; eventId: string; outcome: 'applied' | 'ignored'; reason?: string };

export class WebhookService {
  constructor(private readonly pool: Pool) {}

  /**
   * Idempotent by design. Inside ONE transaction:
   *  1. Insert the event id (PRIMARY KEY). If it already exists -> duplicate, do nothing.
   *  2. Apply the state change.
   *  3. Record the outcome.
   * If step 2 fails, the rollback also removes step 1, so the provider's retry is processed.
   */
  async handle(rawEvent: unknown): Promise<WebhookResult> {
    const event = ProviderEventSchema.parse(rawEvent);

    return withTransaction(this.pool, async (client) => {
      const inserted = await client.query(
        `INSERT INTO webhook_events (event_id, type, payload) VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO NOTHING`,
        [event.id, event.type, event],
      );
      if (inserted.rowCount === 0) {
        logger.info('webhook_duplicate_ignored', { eventId: event.id, type: event.type });
        return { status: 'duplicate', eventId: event.id } as const;
      }

      const { outcome, reason } = await this.apply(client, event);
      await client.query(
        'UPDATE webhook_events SET processed_at = now(), outcome = $2, outcome_reason = $3 WHERE event_id = $1',
        [event.id, outcome, reason ?? null],
      );
      logger.info('webhook_processed', { eventId: event.id, type: event.type, outcome, reason });
      return { status: 'processed', eventId: event.id, outcome, ...(reason ? { reason } : {}) } as const;
    });
  }

  private async apply(client: PoolClient, event: ValidEvent): Promise<{ outcome: 'applied' | 'ignored'; reason?: string }> {
    const rule = EVENT_RULES[event.type];

    // Find the order first so locks are always taken order -> payment (no deadlocks).
    const ref = await client.query<{ order_id: string }>('SELECT order_id FROM payments WHERE id = $1', [event.data.reference]);
    if (ref.rowCount === 0) return { outcome: 'ignored', reason: 'unknown_payment' };
    const orderId = ref.rows[0].order_id;

    const order = (
      await client.query<{ status: OrderStatus }>('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [orderId])
    ).rows[0];
    const payment = (
      await client.query<{ status: PaymentStatus; provider_payment_id: string | null; amount_cents: number; currency: string }>(
        'SELECT status, provider_payment_id, amount_cents, currency FROM payments WHERE id = $1 FOR UPDATE',
        [event.data.reference],
      )
    ).rows[0];

    // The event must describe exactly the payment we created.
    if (payment.provider_payment_id && payment.provider_payment_id !== event.data.provider_payment_id) {
      return { outcome: 'ignored', reason: 'provider_payment_id_mismatch' };
    }
    if (payment.amount_cents !== event.data.amount_cents || payment.currency !== event.data.currency) {
      return { outcome: 'ignored', reason: 'amount_mismatch' };
    }
    // Out-of-order or stale event (e.g. "failed" arriving after "succeeded").
    if (payment.status !== rule.payment.from) {
      return { outcome: 'ignored', reason: `payment_already_${payment.status}` };
    }

    paymentStateMachine.assert(rule.payment.from, rule.payment.to);
    await client.query(
      `UPDATE payments
       SET status = $2, failure_reason = COALESCE($3, failure_reason), updated_at = now(),
           provider_payment_id = COALESCE(provider_payment_id, $4)
       WHERE id = $1`,
      [
        event.data.reference,
        rule.payment.to,
        rule.payment.to === 'failed' ? (event.data.failure_reason ?? 'unknown') : null,
        event.data.provider_payment_id,
      ],
    );

    if (rule.order) {
      if (order.status !== rule.order.from) {
        logger.warn('webhook_order_state_unexpected', { orderId, orderStatus: order.status, eventId: event.id });
        return { outcome: 'applied', reason: `order_left_${order.status}` };
      }
      orderStateMachine.assert(rule.order.from, rule.order.to);
      await client.query('UPDATE orders SET status = $2, updated_at = now() WHERE id = $1', [orderId, rule.order.to]);
    }
    return { outcome: 'applied' };
  }
}
