-- Demo catalog so the API is usable right after `npm run migrate`.
INSERT INTO products (sku, name, price_cents, currency) VALUES
  ('MUG-001',     'Ceramic coffee mug', 24900, 'MXN'),
  ('TSHIRT-001',  'Cotton t-shirt',     34900, 'MXN'),
  ('STICKER-001', 'Sticker pack',        4900, 'MXN');

-- An inactive product, used to show that inactive items cannot be ordered.
INSERT INTO products (sku, name, price_cents, currency, active) VALUES
  ('POSTER-OLD', 'Discontinued poster', 19900, 'MXN', FALSE);
