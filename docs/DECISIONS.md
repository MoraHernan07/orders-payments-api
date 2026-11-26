# Design decisions

Each entry says what was chosen, why, and what was given up.

## 1. Express instead of NestJS or Fastify
**Why:** Express is the most common Node.js framework in job postings and it is minimal: routing, middleware and error handling are all visible in the code. Express 5 also forwards errors from `async` handlers to the error handler automatically.
**Trade-off:** No built-in structure or dependency injection. The project adds its own: modules, services and a `createApp(dependencies)` factory.

## 2. Raw SQL with `pg` instead of an ORM
**Why:** The core of this project is transactions, row locks, `ON CONFLICT` and constraints. Writing SQL directly makes each of these explicit and easy to explain.
**Trade-off:** More code for simple queries and no generated types. Row types are declared by hand in `orders.views.ts`.

## 3. Plain SQL migrations with a small runner
**Why:** Each schema change is a numbered `.sql` file, applied once, in order, inside a transaction, and recorded in `schema_migrations`. It works like a commit history for the database.
**Trade-off:** No automatic "down" migrations. A tool like node-pg-migrate would add those and an advisory lock for parallel runs.

## 4. Money as integer cents
**Why:** Floating point cannot represent values like 0.1 exactly (`0.1 + 0.2 !== 0.3`). Integers are exact. `INTEGER` covers orders up to about 21 million MXN.
**Trade-off:** Amounts must be converted for display (`totalCents / 100`).

## 5. The server computes prices
**Why:** Prices come from the `products` table, and the item schema is `.strict()`, so a client cannot send `"priceCents": 1`. The unit price is copied into `order_items` so later catalog changes do not alter old orders.

## 6. Client idempotency: `Idempotency-Key` + request hash
**Why:** A network timeout leaves the client unsure whether the order was created. Retrying with the same key returns the original order (`200`, `Idempotent-Replayed: true`). A `UNIQUE` constraint plus `INSERT ... ON CONFLICT DO NOTHING` makes this safe under concurrency, and a SHA-256 hash of the normalized body detects a key reused for a different request (`409`).
**Trade-off:** Keys are stored forever. A real system would expire them after some days.

## 7. Webhook idempotency: event id as PRIMARY KEY, in the same transaction
**Why:** Providers deliver "at least once", so duplicates are normal. Inserting the event id and applying its effect in **one transaction** gives exactly-once processing: a duplicate cannot be inserted, and if applying fails, the rollback removes the event row too, so the provider's retry is processed.
**Trade-off:** Every event row is kept (useful for auditing; it would need archiving at scale).

## 8. Two-phase payment start
**Why:** Phase 1 is a short transaction that locks the order and reserves a `pending` payment row. Phase 2 calls the provider **outside** the transaction. Holding a database lock during a network call would block other requests for as long as the provider takes.
**Trade-off:** If the process crashes between phases, a payment can stay `pending`. The roadmap includes a reconciliation job for that case.

## 9. Our payment id is the provider "reference"
**Why:** The webhook finds the payment by our own id, not by the provider id, which avoids a race where the webhook arrives before we saved the provider id. The provider id and the amount are still checked against the event.

## 10. Event rules instead of "trust the event"
**Why:** Each event type can only move a payment from one specific state (`payment.succeeded`: `pending` → `succeeded`). A late or stale event is stored with `outcome = 'ignored'` and a reason, so nothing is lost and nothing is applied twice.

## 11. Locks always in the same order: order, then payment
**Why:** If one transaction locks A then B while another locks B then A, they can wait for each other forever (a deadlock). Every code path here locks the order row first.

## 12. Defense in depth for "one active payment per order"
**Why:** The service checks it under a row lock, and a partial unique index (`WHERE status IN ('pending','succeeded','refund_pending')`) enforces it in the database. If a future bug skips the check, the database still refuses, and the error handler turns that into `409`.

## 13. HMAC signatures over the raw body
**Why:** The webhook route is mounted before `express.json()` so the signature is checked against the exact bytes received. The timestamp is part of the signed content and must be within 5 minutes (replay protection). Signatures are compared with `crypto.timingSafeEqual`.

## 14. Adapter pattern for the provider
**Why:** `PaymentProvider` is an interface. The fake provider makes the project runnable without credentials and lets tests decide exactly when, and how many times, a webhook is delivered. A real provider is one new class.

## 15. Validation with zod, configuration that fails fast
**Why:** Every input (body, headers, URL params, webhook payloads, environment variables) is validated with a schema. The app refuses to start with a missing or weak `WEBHOOK_SECRET`.

## 16. A failed payment does not fail the order
**Why:** A declined card is common and recoverable. The payment becomes `failed` (final), the order stays `pending`, and a new payment can be started.

## 17. Tests against a real PostgreSQL
**Why:** The bugs that matter here (race conditions, constraint violations, transactions) only appear with a real database. Integration tests run the real app with Supertest, including parallel requests. Jest was chosen because it is the most requested test runner in job postings; its API is nearly identical to Vitest's.
**Trade-off:** Tests need a database (Docker locally, a service container in CI).

## 18. Docker for PostgreSQL first, the app optionally
**Why:** Day to day, only the database runs in Docker and the API runs with `tsx watch` for fast reloads and easy debugging. The `full` profile and the multi-stage Dockerfile show how it would ship.
