/**
 * End-to-end demo against a running API (npm run dev).
 * Shows: idempotent order creation, async payment via signed webhook,
 * duplicate webhooks ignored, a declined payment and retry, and a refund.
 *
 *   npm run demo
 */

const BASE_URL = process.env.DEMO_BASE_URL ?? 'http://localhost:3000';

const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
};

let stepNumber = 0;
function step(title: string) {
  console.log(`\n${c.bold(`${++stepNumber}. ${title}`)}`);
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  console.log(c.dim(`   ${method} ${path} -> ${res.status}`));
  return { status: res.status, headers: res.headers, body: json as any };
}

async function waitForOrderStatus(orderId: string, expected: string, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { body } = await fetch(`${BASE_URL}/orders/${orderId}`).then(async (r) => ({ body: (await r.json()) as any }));
    const payment = body.payments.at(-1);
    if (body.status === expected && !['pending', 'refund_pending'].includes(payment?.status)) return body;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Order ${orderId} did not reach '${expected}' in time`);
}

function show(label: string, value: unknown) {
  console.log(`   ${label}: ${c.green(String(value))}`);
}

async function main() {
  step('Check the API and the database');
  const health = await call('GET', '/health');
  show('health', JSON.stringify(health.body));

  step('Create an order (prices come from the catalog, never from the client)');
  const key = `demo-${Date.now()}`;
  const orderBody = { customerEmail: 'demo@example.com', items: [{ sku: 'MUG-001', quantity: 2 }, { sku: 'STICKER-001', quantity: 1 }] };
  const created = await call('POST', '/orders', orderBody, { 'Idempotency-Key': key });
  const orderId: string = created.body.id;
  show('order id', orderId);
  show('total', `${(created.body.totalCents / 100).toFixed(2)} ${created.body.currency}`);

  step('Retry the SAME request with the SAME Idempotency-Key (simulates a network retry)');
  const retried = await call('POST', '/orders', orderBody, { 'Idempotency-Key': key });
  show('same order id?', retried.body.id === orderId);
  show('Idempotent-Replayed header', retried.headers.get('idempotent-replayed'));

  step('Pay the order (the provider answers now, the result arrives later by webhook)');
  const paying = await call('POST', `/orders/${orderId}/pay`, { simulate: 'succeed' });
  const providerPaymentId: string = paying.body.payment.providerPaymentId;
  show('payment status right now', paying.body.payment.status);
  console.log(c.yellow('   waiting for the signed webhook...'));
  const paid = await waitForOrderStatus(orderId, 'paid');
  show('order status after webhook', paid.status);

  step('The provider sends the SAME webhook twice more (this happens in real life)');
  const resent1 = await call('POST', `/dev/fake-provider/payments/${providerPaymentId}/redeliver`);
  const resent2 = await call('POST', `/dev/fake-provider/payments/${providerPaymentId}/redeliver`);
  show('deliveries answered with', [...resent1.body.redelivered, ...resent2.body.redelivered].map((r: any) => r.status).join(', '));
  const afterDuplicates = (await call('GET', `/orders/${orderId}`)).body;
  show('payments on the order', afterDuplicates.payments.length);
  show('order status', afterDuplicates.status);
  console.log(c.dim('   -> the server logs show "webhook_duplicate_ignored": charged exactly once'));

  step('A declined card: the order stays pending and the customer can retry');
  const second = await call('POST', '/orders', { customerEmail: 'demo@example.com', items: [{ sku: 'TSHIRT-001', quantity: 1 }] }, {
    'Idempotency-Key': `demo-declined-${Date.now()}`,
  });
  await call('POST', `/orders/${second.body.id}/pay`, { simulate: 'fail' });
  const declined = await waitForOrderStatus(second.body.id, 'pending');
  show('payment', `${declined.payments[0].status} (${declined.payments[0].failureReason})`);
  show('order', declined.status);
  await call('POST', `/orders/${second.body.id}/pay`, { simulate: 'succeed' });
  const recovered = await waitForOrderStatus(second.body.id, 'paid');
  show('after retry', `${recovered.status} | payments: ${recovered.payments.map((p: any) => p.status).join(' -> ')}`);

  step('Refund the first order');
  const refunding = await call('POST', `/orders/${orderId}/refund`, {});
  show('payment status right now', refunding.body.payment.status);
  const refunded = await waitForOrderStatus(orderId, 'refunded');
  show('order status after webhook', refunded.status);

  step('Invalid moves are rejected by the state machine');
  const payAgain = await call('POST', `/orders/${orderId}/pay`, {});
  show('pay a refunded order', `${payAgain.status} ${payAgain.body.error.code}`);

  console.log(`\n${c.bold(c.green('Demo finished.'))} Inspect the data with:`);
  console.log(c.dim('   docker compose exec db psql -U app -d orders -c "SELECT event_id, type, outcome FROM webhook_events;"\n'));
}

main().catch((error) => {
  console.error(`\nDemo failed: ${error.message}\nIs the API running? Start it with: npm run dev`);
  process.exit(1);
});
