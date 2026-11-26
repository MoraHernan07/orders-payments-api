CREATE TABLE payments (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id             UUID        NOT NULL REFERENCES orders (id),
  provider             TEXT        NOT NULL,
  -- NULL until the provider answers; UNIQUE still allows many NULLs.
  provider_payment_id  TEXT        UNIQUE,
  status               TEXT        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'succeeded', 'failed', 'refund_pending', 'refunded')),
  amount_cents         INTEGER     NOT NULL CHECK (amount_cents > 0),
  currency             CHAR(3)     NOT NULL,
  failure_reason       TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX payments_order_id_idx ON payments (order_id);

-- Safety net enforced by the database itself: an order can have at most one
-- payment that is in flight or has taken the money. Failed payments do not count,
-- so the customer can retry after a decline.
CREATE UNIQUE INDEX payments_one_active_per_order
  ON payments (order_id)
  WHERE status IN ('pending', 'succeeded', 'refund_pending');
