import request from 'supertest';
import type { ProviderEvent } from '../../src/providers/payment-provider';
import { buildSignatureHeader, SIGNATURE_HEADER } from '../../src/providers/signature';
import {
  createOrder,
  createOrderWithPendingPayment,
  createTestContext,
  postWebhook,
  resetDatabase,
  WEBHOOK_SECRET,
} from '../helpers/test-app';

const ctx = createTestContext();

beforeEach(() => resetDatabase(ctx.pool));
afterAll(() => ctx.pool.end());

const getOrder = (id: string) => request(ctx.app).get(`/orders/${id}`);
const countRows = async (table: string) =>
  (await ctx.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

describe('payment flow', () => {
  it('starts a payment as pending and answers 202 Accepted', async () => {
    const { body: order } = await createOrder(ctx.app);
    const res = await request(ctx.app).post(`/orders/${order.id}/pay`).send({});

    expect(res.status).toBe(202);
    expect(res.body.payment).toMatchObject({ status: 'pending', provider: 'fake', amountCents: order.totalCents });
    expect(res.body.payment.providerPaymentId).toMatch(/^fp_/);
    expect(res.body.order.status).toBe('pending');
  });

  it('marks the order paid when the payment.succeeded webhook arrives', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);

    const res = await postWebhook(ctx.app, event);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, status: 'processed', outcome: 'applied' });

    const order = (await getOrder(orderId)).body;
    expect(order.status).toBe('paid');
    expect(order.payments[0].status).toBe('succeeded');
  });

  it('does not allow a second payment while one is in progress', async () => {
    const { orderId } = await createOrderWithPendingPayment(ctx);
    const res = await request(ctx.app).post(`/orders/${orderId}/pay`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_IN_PROGRESS');
  });

  it('starts only one payment when pay requests race each other', async () => {
    const { body: order } = await createOrder(ctx.app);
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => request(ctx.app).post(`/orders/${order.id}/pay`).send({})),
    );
    expect(responses.filter((res) => res.status === 202)).toHaveLength(1);
    expect(await countRows('payments')).toBe(1);
  });

  it('does not allow paying an order that is already paid', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);
    await postWebhook(ctx.app, event);
    const res = await request(ctx.app).post(`/orders/${orderId}/pay`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDER_NOT_PAYABLE');
  });

  it('keeps the order pending after a declined payment, so the customer can retry', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx, 'fail');
    await postWebhook(ctx.app, event);

    let order = (await getOrder(orderId)).body;
    expect(order.status).toBe('pending');
    expect(order.payments[0]).toMatchObject({ status: 'failed', failureReason: 'card_declined' });

    const retry = await request(ctx.app).post(`/orders/${orderId}/pay`).send({ simulate: 'succeed' });
    expect(retry.status).toBe(202);
    const [retryEvent] = ctx.provider.eventsFor(retry.body.payment.providerPaymentId);
    await postWebhook(ctx.app, retryEvent);

    order = (await getOrder(orderId)).body;
    expect(order.status).toBe('paid');
    expect(order.payments.map((p: { status: string }) => p.status)).toEqual(['failed', 'succeeded']);
  });

  it('cannot cancel while a payment is in progress', async () => {
    const { orderId } = await createOrderWithPendingPayment(ctx);
    const res = await request(ctx.app).post(`/orders/${orderId}/cancel`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_IN_PROGRESS');
  });
});

describe('webhook idempotency', () => {
  it('applies the same event only once, no matter how many times it is delivered', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);

    const results = [];
    for (let i = 0; i < 3; i++) results.push((await postWebhook(ctx.app, event)).body.status);

    expect(results).toEqual(['processed', 'duplicate', 'duplicate']);
    expect(await countRows('webhook_events')).toBe(1);
    const order = (await getOrder(orderId)).body;
    expect(order.status).toBe('paid');
    expect(order.payments).toHaveLength(1);
  });

  it('processes exactly once when duplicate deliveries arrive at the same time', async () => {
    const { event } = await createOrderWithPendingPayment(ctx);
    const responses = await Promise.all(Array.from({ length: 8 }, () => postWebhook(ctx.app, event)));

    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(responses.filter((res) => res.body.status === 'processed')).toHaveLength(1);
    expect(await countRows('webhook_events')).toBe(1);
  });

  it('ignores a stale event that arrives after the payment already succeeded', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);
    await postWebhook(ctx.app, event);

    const stale: ProviderEvent = {
      ...event,
      id: 'evt_stale_failure',
      type: 'payment.failed',
      data: { ...event.data, failure_reason: 'card_declined' },
    };
    const res = await postWebhook(ctx.app, stale);
    expect(res.body).toMatchObject({ status: 'processed', outcome: 'ignored', reason: 'payment_already_succeeded' });
    expect((await getOrder(orderId)).body.status).toBe('paid');
  });

  it('ignores an event whose amount does not match the payment', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);
    const forged = { ...event, id: 'evt_wrong_amount', data: { ...event.data, amount_cents: 1 } };
    const res = await postWebhook(ctx.app, forged);
    expect(res.body).toMatchObject({ outcome: 'ignored', reason: 'amount_mismatch' });
    expect((await getOrder(orderId)).body.status).toBe('pending');
  });

  it('ignores an event for a payment we do not know', async () => {
    const { event } = await createOrderWithPendingPayment(ctx);
    const unknown = { ...event, id: 'evt_unknown', data: { ...event.data, reference: '7b0e2b8e-1c1f-4c55-9d3e-2a6f1e7a9c10' } };
    const res = await postWebhook(ctx.app, unknown);
    expect(res.body).toMatchObject({ outcome: 'ignored', reason: 'unknown_payment' });
  });

  it('rejects a malformed event body with 400', async () => {
    const res = await postWebhook(ctx.app, { id: 'evt_x', type: 'payment.exploded' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('webhook security', () => {
  it('rejects an event signed with the wrong secret and changes nothing', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);
    const res = await postWebhook(ctx.app, event, { secret: 'attacker_secret_value_123' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    expect((await getOrder(orderId)).body.status).toBe('pending');
    expect(await countRows('webhook_events')).toBe(0);
  });

  it('rejects a body that was modified after signing', async () => {
    const { orderId, event } = await createOrderWithPendingPayment(ctx);
    const original = JSON.stringify(event);
    const tampered = original.replace('payment.succeeded', 'payment.failed');

    const res = await request(ctx.app)
      .post('/webhooks/fake-provider')
      .set('content-type', 'application/json')
      .set(SIGNATURE_HEADER, buildSignatureHeader(WEBHOOK_SECRET, original)) // signature of the ORIGINAL body
      .send(tampered);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    expect((await getOrder(orderId)).body.status).toBe('pending');
  });

  it('rejects a request with no signature header', async () => {
    const { event } = await createOrderWithPendingPayment(ctx);
    const res = await request(ctx.app)
      .post('/webhooks/fake-provider')
      .set('content-type', 'application/json')
      .send(JSON.stringify(event));
    expect(res.status).toBe(400);
  });
});

describe('refund flow', () => {
  async function paidOrder() {
    const pending = await createOrderWithPendingPayment(ctx);
    await postWebhook(ctx.app, pending.event);
    return pending;
  }

  it('refunds a paid order: refund_pending, then refunded after the webhook', async () => {
    const { orderId, providerPaymentId } = await paidOrder();

    const res = await request(ctx.app).post(`/orders/${orderId}/refund`).send({});
    expect(res.status).toBe(202);
    expect(res.body.payment.status).toBe('refund_pending');
    expect(res.body.order.status).toBe('paid');

    const refundEvent = ctx.provider.eventsFor(providerPaymentId).find((e) => e.type === 'refund.succeeded')!;
    await postWebhook(ctx.app, refundEvent);

    const order = (await getOrder(orderId)).body;
    expect(order.status).toBe('refunded');
    expect(order.payments[0].status).toBe('refunded');
  });

  it('does not accept a second refund request while one is pending', async () => {
    const { orderId } = await paidOrder();
    await request(ctx.app).post(`/orders/${orderId}/refund`).send({});
    const second = await request(ctx.app).post(`/orders/${orderId}/refund`).send({});
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('INVALID_PAYMENT_TRANSITION');
  });

  it('returns the payment to succeeded if the refund fails', async () => {
    const { orderId, providerPaymentId } = await paidOrder();
    await request(ctx.app).post(`/orders/${orderId}/refund`).send({ simulate: 'fail' });

    const failedRefund = ctx.provider.eventsFor(providerPaymentId).find((e) => e.type === 'refund.failed')!;
    await postWebhook(ctx.app, failedRefund);

    const order = (await getOrder(orderId)).body;
    expect(order.status).toBe('paid');
    expect(order.payments[0].status).toBe('succeeded');
  });

  it('cannot refund an order that was never paid', async () => {
    const { body: order } = await createOrder(ctx.app);
    const res = await request(ctx.app).post(`/orders/${order.id}/refund`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_ORDER_TRANSITION');
  });
});
