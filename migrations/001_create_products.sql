-- Product catalog. The server reads prices from here; clients never send prices.
CREATE TABLE products (
  sku          TEXT        PRIMARY KEY,
  name         TEXT        NOT NULL,
  price_cents  INTEGER     NOT NULL CHECK (price_cents > 0),
  currency     CHAR(3)     NOT NULL DEFAULT 'MXN',
  active       BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
