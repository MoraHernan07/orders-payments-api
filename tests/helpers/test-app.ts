import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { createApp } from '../../src/app';
import { createPool } from '../../src/db/pool';
import { FakePaymentProvider } from '../../src/providers/fake-provider';
import type { ProviderEvent } from '../../src/providers/payment-provider';
import { buildSignatureHeader, SIGNATURE_HEADER } from '../../src/providers/signature';

export const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET!;

export interface TestContext {
  app: Express;
  pool: Pool;
  provider: FakePaymentProvider;
}

/** Real Express app + real Postgres + fake provider that never sends webhooks on its own. */
export function createTestContext(): TestContext {
  const pool = createPool(process.env.TEST_DATABASE_URL!);
  const provider = new FakePaymentProvider({
    webhookUrl: 'http://unused.invalid',
    webhookSecret: WEBHOOK_SECRET,
    deliveryDelayMs: 0,
    autoDeliver: false,
  });
  const app = createApp({ pool, provider, fakeProvider: provider, config: { NODE_ENV: 'test', WEBHOOK_SECRET } });
  return { app, pool, provider };
}

export async function resetDatabase(pool: Pool): Promise<void> {
  await pool.query('TRUNCATE webhook_events, payments, order_items, orders RESTART IDENTITY CASCADE');
}

let keyCounter = 0;
export const newIdempotencyKey = () => `test-key-${Date.now()}-${++keyCounter}`;

export const sampleOrder = {
  customerEmail: 'Ana@Example.com',
  items: [
    { sku: 'MUG-001', quantity: 2 },
    { sku: 'STICKER-001', quantity: 1 },
  ],
};

export async function createOrder(app: Express, body: object = sampleOrder, key = newIdempotencyKey()) {
  return request(app).post('/orders').set('Idempotency-Key', key).send(body);
}

/** Delivers an event to the webhook endpoint with a valid signature (or a custom one). */
export function postWebhook(app: Express, event: ProviderEvent | object, options: { secret?: string; body?: string } = {}) {
  const body = options.body ?? JSON.stringify(event);
  return request(app)
    .post('/webhooks/fake-provider')
    .set('content-type', 'application/json')
    .set(SIGNATURE_HEADER, buildSignatureHeader(options.secret ?? WEBHOOK_SECRET, body))
    .send(body);
}

/** Creates an order, starts a payment and returns the event the provider generated (not delivered yet). */
export async function createOrderWithPendingPayment(ctx: TestContext, simulate: 'succeed' | 'fail' = 'succeed') {
  const created = await createOrder(ctx.app);
  const orderId: string = created.body.id;
  const paid = await request(ctx.app).post(`/orders/${orderId}/pay`).send({ simulate });
  const providerPaymentId: string = paid.body.payment.providerPaymentId;
  const [event] = ctx.provider.eventsFor(providerPaymentId);
  return { orderId, paymentId: paid.body.payment.id as string, providerPaymentId, event };
}
