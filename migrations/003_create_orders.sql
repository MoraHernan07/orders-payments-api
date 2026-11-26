CREATE TABLE orders (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_email   TEXT        NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'paid', 'cancelled', 'refunded')),
  total_cents      INTEGER     NOT NULL CHECK (total_cents > 0),
  currency         CHAR(3)     NOT NULL,
  -- Client-supplied key that makes POST /orders safe to retry.
  idempotency_key  TEXT        NOT NULL UNIQUE,
  -- Hash of the request body, to detect a key reused with a different body.
  request_hash     TEXT        NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE order_items (
  id                BIGINT  GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id          UUID    NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  sku               TEXT    NOT NULL REFERENCES products (sku),
  quantity          INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100),
  -- Price copied at purchase time: later catalog changes must not alter old orders.
  unit_price_cents  INTEGER NOT NULL CHECK (unit_price_cents > 0),
  UNIQUE (order_id, sku)
);

CREATE INDEX order_items_order_id_idx ON order_items (order_id);
