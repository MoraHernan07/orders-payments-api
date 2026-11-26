import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction';
import { orderStateMachine, paymentStateMachine } from '../../domain/state-machine';
import { AppError, notFound } from '../../http/errors';
import { logger } from '../../config/logger';
import type { PaymentProvider, SimulatedOutcome } from '../../providers/payment-provider';
import type { OrderService } from '../orders/orders.service';
import type { OrderRow, OrderView, PaymentRow, PaymentView } from '../orders/orders.views';

export class PaymentService {
  constructor(
    private readonly pool: Pool,
    private readonly provider: PaymentProvider,
    private readonly orders: OrderService,
  ) {}

  /**
   * Two phases on purpose:
   *  1. Short transaction: lock the order, check the rules, reserve a payment row.
   *  2. Call the provider OUTSIDE the transaction (never hold locks during network calls).
   * The final result arrives later through the webhook.
   */
  async startPayment(orderId: string, simulate?: SimulatedOutcome): Promise<{ order: OrderView; payment: PaymentView }> {
    const payment = await withTransaction(this.pool, async (client) => {
      const order = await lockOrder(client, orderId);
      if (order.status !== 'pending') {
        throw new AppError(409, 'ORDER_NOT_PAYABLE', `Order is '${order.status}'; only pending orders can be paid`);
      }
      const active = await client.query(
        "SELECT 1 FROM payments WHERE order_id = $1 AND status IN ('pending', 'succeeded', 'refund_pending')",
        [orderId],
      );
      if (active.rowCount) {
        throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'This order already has a payment in progress');
      }
      const { rows } = await client.query<PaymentRow>(
        `INSERT INTO payments (order_id, provider, amount_cents, currency)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [orderId, this.provider.name, order.total_cents, order.currency],
      );
      return rows[0];
    });

    try {
      const { providerPaymentId } = await this.provider.createPayment({
        reference: payment.id,
        amountCents: payment.amount_cents,
        currency: payment.currency,
        simulate,
      });
      await this.pool.query(
        'UPDATE payments SET provider_payment_id = $2, updated_at = now() WHERE id = $1',
        [payment.id, providerPaymentId],
      );
      logger.info('payment_started', { orderId, paymentId: payment.id, providerPaymentId });
    } catch (error) {
      await this.pool.query(
        `UPDATE payments SET status = 'failed', failure_reason = 'provider_unavailable', updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [payment.id],
      );
      logger.error('payment_provider_error', { orderId, paymentId: payment.id, message: (error as Error).message });
      throw new AppError(502, 'PROVIDER_UNAVAILABLE', 'The payment provider could not be reached; please retry');
    }

    return this.withPayment(orderId, payment.id);
  }

  /** Full refund of the succeeded payment. Final result also arrives by webhook. */
  async requestRefund(orderId: string, simulate?: SimulatedOutcome): Promise<{ order: OrderView; payment: PaymentView }> {
    const payment = await withTransaction(this.pool, async (client) => {
      const order = await lockOrder(client, orderId);
      orderStateMachine.assert(order.status, 'refunded');

      // Lock order first, then payment: the same order everywhere avoids deadlocks.
      const { rows } = await client.query<PaymentRow>(
        "SELECT * FROM payments WHERE order_id = $1 AND status IN ('succeeded', 'refund_pending') FOR UPDATE",
        [orderId],
      );
      const current = rows[0];
      if (!current) throw new AppError(409, 'NO_REFUNDABLE_PAYMENT', 'This order has no succeeded payment to refund');
      paymentStateMachine.assert(current.status, 'refund_pending'); // a second refund request stops here

      await client.query(
        "UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = $1",
        [current.id],
      );
      return current;
    });

    try {
      await this.provider.refundPayment({
        providerPaymentId: payment.provider_payment_id!,
        reference: payment.id,
        amountCents: payment.amount_cents,
        currency: payment.currency,
        simulate,
      });
      logger.info('refund_requested', { orderId, paymentId: payment.id });
    } catch (error) {
      await this.pool.query(
        "UPDATE payments SET status = 'succeeded', updated_at = now() WHERE id = $1 AND status = 'refund_pending'",
        [payment.id],
      );
      logger.error('refund_provider_error', { orderId, paymentId: payment.id, message: (error as Error).message });
      throw new AppError(502, 'PROVIDER_UNAVAILABLE', 'The payment provider could not be reached; please retry');
    }

    return this.withPayment(orderId, payment.id);
  }

  private async withPayment(orderId: string, paymentId: string) {
    const order = await this.orders.getOrder(orderId);
    const payment = order.payments.find((p) => p.id === paymentId)!;
    return { order, payment };
  }
}

async function lockOrder(client: PoolClient, orderId: string) {
  const { rows } = await client.query<Pick<OrderRow, 'id' | 'status' | 'total_cents' | 'currency'>>(
    'SELECT id, status, total_cents, currency FROM orders WHERE id = $1 FOR UPDATE',
    [orderId],
  );
  if (rows.length === 0) throw notFound('Order');
  return rows[0];
}
