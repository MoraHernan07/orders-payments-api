/**
 * Records a real run of the API and writes it to docs/assets/demo-data.js,
 * the data the GitHub Pages walkthrough replays.
 *
 *   npm run dev > server.log        (terminal 1, API running)
 *   npx tsx scripts/capture-demo.ts server.log docs/assets/demo-data.js   (terminal 2)
 *
 * Run it on a fresh database: it creates its own orders and reads the rows back.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { Client } from 'pg';

const BASE = process.env.DEMO_BASE_URL ?? 'http://localhost:3000';
const LOG = process.argv[2];
const OUT = process.argv[3];
const db = new Client({ connectionString: process.env.DATABASE_URL ?? 'postgres://app:app@localhost:5432/orders' });

type Call = { kind: 'call'; method: string; path: string; reqHeaders: Record<string, string>; reqBody?: unknown; status: number; resHeaders: Record<string, string>; resBody: unknown };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let logCursor = 0;
function newLogs() {
  const lines = readFileSync(LOG, 'utf8').split('\n').filter(Boolean);
  const out = lines.slice(logCursor).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  logCursor = lines.length;
  return out;
}

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Call> {
  const reqHeaders = body === undefined ? { ...headers } : { 'content-type': 'application/json', ...headers };
  const res = await fetch(BASE + path, { method, headers: reqHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
  const resBody = await res.json().catch(() => null);
  const resHeaders: Record<string, string> = {};
  for (const h of ['idempotent-replayed', 'location']) { const v = res.headers.get(h); if (v) resHeaders[h] = v; }
  return { kind: 'call', method, path, reqHeaders, reqBody: body, status: res.status, resHeaders, resBody };
}
async function waitFor(orderId: string, expected: string) {
  for (let i = 0; i < 60; i++) {
    const o: any = await (await fetch(`${BASE}/orders/${orderId}`)).json();
    const p = o.payments.at(-1);
    if (o.status === expected && !['pending', 'refund_pending'].includes(p?.status)) return o;
    await sleep(250);
  }
  throw new Error('timeout ' + orderId);
}
const events = async (ids: string[]) => (await db.query(
  `SELECT event_id, type, outcome, outcome_reason, received_at FROM webhook_events WHERE payload->'data'->>'provider_payment_id' = ANY($1) ORDER BY received_at`, [ids])).rows;

async function main() {
  await db.connect();
  newLogs();
  const scenarios: any[] = [];
  const run = async (id: string, fn: (s: any[]) => Promise<void>) => {
    const steps: any[] = []; await fn(steps); await sleep(300);
    scenarios.push({ id, steps, logs: newLogs() });
  };
  const key = 'checkout-7f3a9c21';
  const body = { customerEmail: 'ana@example.com', items: [{ sku: 'MUG-001', quantity: 2 }, { sku: 'STICKER-001', quantity: 1 }] };
  let orderId = '';
  let fpId = '';

  await run('create', async (s) => { const c = await call('POST', '/orders', body, { 'Idempotency-Key': key }); orderId = (c.resBody as any).id; s.push(c); });
  await run('retry', async (s) => { s.push(await call('POST', '/orders', body, { 'Idempotency-Key': key })); });
  await run('key-reuse', async (s) => { s.push(await call('POST', '/orders', { ...body, items: [{ sku: 'MUG-001', quantity: 5 }] }, { 'Idempotency-Key': key })); });
  await run('client-price', async (s) => { s.push(await call('POST', '/orders', { customerEmail: 'ana@example.com', items: [{ sku: 'MUG-001', quantity: 1, priceCents: 100 }] }, { 'Idempotency-Key': 'checkout-hacker-01' })); });
  await run('pay', async (s) => {
    const c = await call('POST', `/orders/${orderId}/pay`, { simulate: 'succeed' }); fpId = (c.resBody as any).payment.providerPaymentId; s.push(c);
    const o = await waitFor(orderId, 'paid'); s.push({ kind: 'snapshot', order: o, events: await events([fpId]) });
  });
  await run('duplicates', async (s) => {
    s.push(await call('POST', `/dev/fake-provider/payments/${fpId}/redeliver`));
    s.push(await call('POST', `/dev/fake-provider/payments/${fpId}/redeliver`));
    s.push(await call('GET', `/orders/${orderId}`));
    s.push({ kind: 'snapshot', events: await events([fpId]) });
  });
  await run('forged', async (s) => {
    const fake = JSON.stringify({ id: 'evt_forged_001', type: 'payment.succeeded', data: { provider_payment_id: 'fp_attacker', reference: 'x', amount_cents: 1, currency: 'MXN' } });
    const ts = Math.floor(Date.now() / 1000);
    const headers = { 'content-type': 'application/json', 'provider-signature': `t=${ts},v1=${'0'.repeat(64)}` };
    const res = await fetch(`${BASE}/webhooks/fake-provider`, { method: 'POST', headers, body: fake });
    s.push({ kind: 'call', method: 'POST', path: '/webhooks/fake-provider', reqHeaders: headers, reqBody: JSON.parse(fake), status: res.status, resHeaders: {}, resBody: await res.json() });
  });
  let o2 = '';
  await run('declined', async (s) => {
    const c = await call('POST', '/orders', { customerEmail: 'luis@example.com', items: [{ sku: 'TSHIRT-001', quantity: 1 }] }, { 'Idempotency-Key': 'checkout-b81e44d0' });
    o2 = (c.resBody as any).id; s.push(c);
    s.push(await call('POST', `/orders/${o2}/pay`, { simulate: 'fail' }));
    s.push({ kind: 'snapshot', order: await waitFor(o2, 'pending') });
    s.push(await call('POST', `/orders/${o2}/pay`, { simulate: 'succeed' }));
    s.push({ kind: 'snapshot', order: await waitFor(o2, 'paid') });
  });
  await run('double-click', async (s) => {
    const c = await call('POST', '/orders', { customerEmail: 'sofia@example.com', items: [{ sku: 'MUG-001', quantity: 1 }] }, { 'Idempotency-Key': 'checkout-c19d0a57' });
    const id = (c.resBody as any).id; s.push(c);
    const [a, b] = await Promise.all([call('POST', `/orders/${id}/pay`, {}), call('POST', `/orders/${id}/pay`, {})]);
    s.push({ kind: 'parallel', calls: [a, b] });
    s.push({ kind: 'snapshot', order: await waitFor(id, 'paid') });
  });
  await run('refund', async (s) => {
    s.push(await call('POST', `/orders/${orderId}/refund`, {}));
    s.push({ kind: 'snapshot', order: await waitFor(orderId, 'refunded'), events: await events([fpId]) });
  });
  await run('invalid', async (s) => { s.push(await call('POST', `/orders/${orderId}/pay`, {})); });

  const data = { capturedAt: new Date().toISOString(), scenarios };
  writeFileSync(OUT, `// Generated by scripts/capture-demo.ts from a real run of the API. Do not edit by hand.\nwindow.DEMO_DATA = ${JSON.stringify(data, null, 1)};\n`);
  await db.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
