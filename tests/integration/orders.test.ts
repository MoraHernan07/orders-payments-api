import request from 'supertest';
import { createOrder, createTestContext, newIdempotencyKey, resetDatabase, sampleOrder } from '../helpers/test-app';

const ctx = createTestContext();

beforeEach(() => resetDatabase(ctx.pool));
afterAll(() => ctx.pool.end());

describe('GET /health and /products', () => {
  it('reports the database as up', async () => {
    const res = await request(ctx.app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', database: 'up' });
  });

  it('lists only active products', async () => {
    const res = await request(ctx.app).get('/products');
    expect(res.status).toBe(200);
    expect(res.body.map((p: { sku: string }) => p.sku)).toEqual(['MUG-001', 'STICKER-001', 'TSHIRT-001']);
  });
});

describe('POST /orders', () => {
  it('creates a pending order with the total computed from catalog prices', async () => {
    const res = await createOrder(ctx.app);

    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/orders/${res.body.id}`);
    expect(res.headers['idempotent-replayed']).toBe('false');
    expect(res.body).toMatchObject({
      status: 'pending',
      customerEmail: 'ana@example.com', // normalized
      totalCents: 2 * 24900 + 4900,
      currency: 'MXN',
      payments: [],
    });
    expect(res.body.items).toEqual([
      { sku: 'MUG-001', name: 'Ceramic coffee mug', quantity: 2, unitPriceCents: 24900, lineTotalCents: 49800 },
      { sku: 'STICKER-001', name: 'Sticker pack', quantity: 1, unitPriceCents: 4900, lineTotalCents: 4900 },
    ]);
  });

  it('does not accept a client-sent price', async () => {
    const res = await createOrder(ctx.app, {
      customerEmail: 'ana@example.com',
      items: [{ sku: 'MUG-001', quantity: 1, priceCents: 1 }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('requires an Idempotency-Key header', async () => {
    const res = await request(ctx.app).post('/orders').send(sampleOrder);
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].message).toMatch(/Idempotency-Key/);
  });

  it('returns the same order when the same request is retried with the same key', async () => {
    const key = newIdempotencyKey();
    const first = await createOrder(ctx.app, sampleOrder, key);
    const retry = await createOrder(ctx.app, sampleOrder, key);

    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    const { rows } = await ctx.pool.query('SELECT count(*)::int AS n FROM orders');
    expect(rows[0].n).toBe(1);
  });

  it('treats item order as irrelevant for idempotency', async () => {
    const key = newIdempotencyKey();
    const first = await createOrder(ctx.app, sampleOrder, key);
    const reordered = { ...sampleOrder, items: [...sampleOrder.items].reverse() };
    const retry = await createOrder(ctx.app, reordered, key);
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
  });

  it('rejects the same key with a different body', async () => {
    const key = newIdempotencyKey();
    await createOrder(ctx.app, sampleOrder, key);
    const res = await createOrder(ctx.app, { ...sampleOrder, items: [{ sku: 'MUG-001', quantity: 5 }] }, key);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('creates exactly one order when identical requests race each other', async () => {
    const key = newIdempotencyKey();
    const responses = await Promise.all(Array.from({ length: 8 }, () => createOrder(ctx.app, sampleOrder, key)));

    const ids = new Set(responses.map((res) => res.body.id));
    expect(ids.size).toBe(1);
    expect(responses.filter((res) => res.status === 201)).toHaveLength(1);
    const { rows } = await ctx.pool.query('SELECT count(*)::int AS n FROM orders');
    expect(rows[0].n).toBe(1);
  });

  it.each([
    ['unknown SKU', { customerEmail: 'a@b.co', items: [{ sku: 'NOPE', quantity: 1 }] }, 422, 'UNKNOWN_SKU'],
    ['inactive SKU', { customerEmail: 'a@b.co', items: [{ sku: 'POSTER-OLD', quantity: 1 }] }, 422, 'UNKNOWN_SKU'],
    ['invalid email', { customerEmail: 'not-an-email', items: [{ sku: 'MUG-001', quantity: 1 }] }, 400, 'VALIDATION_ERROR'],
    ['zero quantity', { customerEmail: 'a@b.co', items: [{ sku: 'MUG-001', quantity: 0 }] }, 400, 'VALIDATION_ERROR'],
    ['no items', { customerEmail: 'a@b.co', items: [] }, 400, 'VALIDATION_ERROR'],
    [
      'duplicated SKU',
      { customerEmail: 'a@b.co', items: [{ sku: 'MUG-001', quantity: 1 }, { sku: 'MUG-001', quantity: 2 }] },
      400,
      'VALIDATION_ERROR',
    ],
  ])('rejects %s', async (_name, body, status, code) => {
    const res = await createOrder(ctx.app, body);
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
  });

  it('rejects malformed JSON with a clear error', async () => {
    const res = await request(ctx.app)
      .post('/orders')
      .set('Idempotency-Key', newIdempotencyKey())
      .set('content-type', 'application/json')
      .send('{"customerEmail":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });
});

describe('GET /orders/:id', () => {
  it('returns 404 for an order that does not exist', async () => {
    const res = await request(ctx.app).get('/orders/7b0e2b8e-1c1f-4c55-9d3e-2a6f1e7a9c10');
    expect(res.status).toBe(404);
  });

  it('returns 400 for an id that is not a UUID', async () => {
    const res = await request(ctx.app).get('/orders/123');
    expect(res.status).toBe(400);
  });
});

describe('POST /orders/:id/cancel', () => {
  it('cancels a pending order once', async () => {
    const { body: order } = await createOrder(ctx.app);

    const first = await request(ctx.app).post(`/orders/${order.id}/cancel`);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('cancelled');

    const second = await request(ctx.app).post(`/orders/${order.id}/cancel`);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('INVALID_ORDER_TRANSITION');
  });

  it('a cancelled order cannot be paid', async () => {
    const { body: order } = await createOrder(ctx.app);
    await request(ctx.app).post(`/orders/${order.id}/cancel`);
    const res = await request(ctx.app).post(`/orders/${order.id}/pay`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ORDER_NOT_PAYABLE');
  });
});

describe('unknown routes', () => {
  it('answer 404 in the standard error format', async () => {
    const res = await request(ctx.app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});
