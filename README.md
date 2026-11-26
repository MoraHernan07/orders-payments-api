# orders-payments-api

**[Live walkthrough: replay a real run of the API](https://morahernan07.github.io/orders-payments-api/)**

A REST API for orders and payments that handles the hard parts of real payment systems: **retries, duplicate webhooks, out-of-order events and concurrent requests**, without ever charging a customer twice.

Built with **TypeScript, Node.js, Express, PostgreSQL and Docker**. Tested with **Jest + Supertest** against a real database (65 tests), with CI on GitHub Actions.

> The payment provider is simulated (`FakePaymentProvider`) behind an adapter interface, so the API can be run and demoed without real money or API keys. A real provider such as Mercado Pago or Stripe would be one new class that implements the same interface.

## What it demonstrates

| Problem in real payment systems | How this API handles it |
|---|---|
| The client retries `POST /orders` after a timeout | `Idempotency-Key` header + `UNIQUE` constraint: same key returns the same order |
| The same key is reused with a different body | Request hash comparison → `409 IDEMPOTENCY_KEY_REUSED` |
| The provider sends the same webhook several times | `webhook_events.event_id` is a `PRIMARY KEY`; insert + state change run in one transaction |
| Duplicate webhooks arrive at the same time | Row locks (`SELECT ... FOR UPDATE`) and `ON CONFLICT DO NOTHING`, tested with parallel requests |
| Someone forges a webhook | HMAC-SHA256 signature over `timestamp.rawBody`, constant-time comparison, 5-minute replay window |
| A stale event arrives late ("failed" after "succeeded") | Each event type may only move a payment from one specific state; otherwise it is recorded as `ignored` |
| Two "pay" clicks at once | Order row lock + a partial unique index: at most one active payment per order |
| The client sends its own price | The server computes totals from the catalog; extra fields are rejected |
| A card is declined | The payment fails, the order stays `pending`, and the customer can pay again |

## How a payment works

```mermaid
sequenceDiagram
    participant C as Client
    participant API as orders-payments-api
    participant DB as PostgreSQL
    participant P as Payment provider (fake)

    C->>API: POST /orders (Idempotency-Key)
    API->>DB: INSERT order + items (one transaction)
    API-->>C: 201 Created (status: pending)

    C->>API: POST /orders/:id/pay
    API->>DB: lock order, INSERT payment (pending)
    API->>P: createPayment(reference = payment id)
    P-->>API: provider payment id
    API-->>C: 202 Accepted (payment: pending)

    P->>API: POST /webhooks/fake-provider (signed)
    API->>API: verify HMAC signature
    API->>DB: BEGIN, INSERT event (dedupe), payment → succeeded, order → paid, COMMIT
    API-->>P: 200 OK

    P->>API: same webhook again (retry)
    API->>DB: INSERT event → already exists
    API-->>P: 200 OK (duplicate, nothing changes)
```

## State machines

```
Order:    pending ──► paid ──► refunded
             └──────► cancelled

Payment:  pending ──► succeeded ──► refund_pending ──► refunded
             └──────► failed              └──────────► succeeded (refund failed)
```

Allowed transitions live in [`src/domain/state-machine.ts`](src/domain/state-machine.ts); the database also enforces valid values with `CHECK` constraints.

## Quick start

Requirements: Node.js 22+, Docker Desktop.

```bash
cp .env.example .env               # then set WEBHOOK_SECRET (openssl rand -hex 32)
docker compose up -d               # PostgreSQL 16 (+ an orders_test database)
npm install
npm run migrate                    # creates the tables and the demo catalog
npm run dev                        # API on http://localhost:3000
```

In a second terminal:

```bash
npm run demo                       # end-to-end walkthrough of every flow
```

Run everything in containers instead (API + database):

```bash
docker compose --profile full up --build
```

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | API and database status |
| `GET` | `/products` | Active catalog |
| `POST` | `/orders` | Create an order. Requires `Idempotency-Key` header |
| `GET` | `/orders/:id` | Order with items and payments |
| `POST` | `/orders/:id/pay` | Start a payment → `202`. Body (fake provider only): `{ "simulate": "succeed" \| "fail" }` |
| `POST` | `/orders/:id/cancel` | Cancel a pending order with no payment in progress |
| `POST` | `/orders/:id/refund` | Full refund of a paid order → `202` |
| `POST` | `/webhooks/fake-provider` | Signed provider events |
| `POST` | `/dev/fake-provider/payments/:providerPaymentId/redeliver` | Dev only: resend a payment's webhooks |

Example:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-2026-0001" \
  -d '{"customerEmail":"ana@example.com","items":[{"sku":"MUG-001","quantity":2}]}'
```

Errors always have the same shape:

```json
{ "error": { "code": "IDEMPOTENCY_KEY_REUSED", "message": "This Idempotency-Key was already used with a different request body" } }
```

## Database

| Table | Purpose | Key constraints |
|---|---|---|
| `products` | Catalog and prices | `price_cents > 0` |
| `orders` | One row per order | `UNIQUE (idempotency_key)`, `CHECK (status IN ...)` |
| `order_items` | Lines of an order, with the price at purchase time | `FOREIGN KEY` to orders and products, `UNIQUE (order_id, sku)` |
| `payments` | Payment attempts | Partial unique index: one active payment per order |
| `webhook_events` | Every accepted provider event and its outcome | `PRIMARY KEY (event_id)` |

Money is stored as integer cents (`INTEGER`), never as floating point. Migrations are plain SQL files in [`migrations/`](migrations), applied in order by a small runner that records them in `schema_migrations`.

Inspect the data:

```bash
docker compose exec db psql -U app -d orders
SELECT event_id, type, outcome, outcome_reason FROM webhook_events ORDER BY received_at;
```

## Tests

```bash
npm test                 # 65 tests: unit + integration against the orders_test database
npm run test:coverage
```

Integration tests use the real Express app and a real PostgreSQL database, including tests that fire requests **in parallel** to prove there is exactly one order, one payment and one processed webhook. A guard refuses to run tests against any database whose name does not end in `_test`.

## Project structure

```
src/
  app.ts                  Express app built from injected dependencies
  server.ts               Process entry point and graceful shutdown
  config/                 Environment validation (zod) and structured logs
  db/                     Pool, transaction helper, migration runner
  domain/                 Order and payment state machines
  http/                   AppError and the central error handler
  providers/              PaymentProvider interface, fake provider, HMAC signatures
  modules/
    orders/               Routes, validation schemas, service, response mapping
    payments/             Start payment and refund
    webhooks/             Signature check and idempotent event processing
    products/ health/ dev/
migrations/               Plain SQL, numbered
tests/unit/               State machine and signature tests
tests/integration/        HTTP + database tests
scripts/demo.ts           End-to-end demo
```

## Design decisions

The reasoning behind each choice (Express, raw SQL instead of an ORM, two-phase payments, lock ordering, and more) is written up in [docs/DECISIONS.md](docs/DECISIONS.md).

## Roadmap

- Mercado Pago sandbox adapter implementing `PaymentProvider`
- Partial refunds (a `refunds` table)
- Background job that reconciles payments stuck in `pending`
- OpenAPI documentation

## Author

Luis Morales Hernandez · [GitHub](https://github.com/MoraHernan07) · [LinkedIn](https://www.linkedin.com/in/luismorales-web3)

License: MIT
