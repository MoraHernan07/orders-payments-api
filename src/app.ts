import express, { type Express } from 'express';
import type { Pool } from 'pg';
import type { Config } from './config/env';
import { errorHandler, notFoundHandler } from './http/error-handler';
import type { PaymentProvider } from './providers/payment-provider';
import type { FakePaymentProvider } from './providers/fake-provider';
import { OrderService } from './modules/orders/orders.service';
import { PaymentService } from './modules/payments/payments.service';
import { WebhookService } from './modules/webhooks/webhooks.service';
import { ordersRouter } from './modules/orders/orders.routes';
import { webhooksRouter } from './modules/webhooks/webhooks.routes';
import { productsRouter } from './modules/products/products.routes';
import { healthRouter } from './modules/health/health.routes';
import { devRouter } from './modules/dev/dev.routes';

export interface AppDependencies {
  pool: Pool;
  provider: PaymentProvider;
  config: Pick<Config, 'NODE_ENV' | 'WEBHOOK_SECRET'>;
  /** Present only when running with the fake provider. Enables /dev routes outside production. */
  fakeProvider?: FakePaymentProvider;
}

/**
 * Builds the Express app from its dependencies (dependency injection).
 * server.ts passes real ones; tests pass a test database and a manual fake provider.
 */
export function createApp({ pool, provider, config, fakeProvider }: AppDependencies): Express {
  const orders = new OrderService(pool);
  const payments = new PaymentService(pool, provider, orders);
  const webhooks = new WebhookService(pool);

  const app = express();
  app.disable('x-powered-by');

  app.use('/webhooks', webhooksRouter({ webhooks, secret: config.WEBHOOK_SECRET })); // raw body, before JSON parser
  app.use(express.json({ limit: '100kb' }));

  app.use(healthRouter(pool));
  app.use('/products', productsRouter(pool));
  app.use('/orders', ordersRouter({ orders, payments }));
  if (fakeProvider && config.NODE_ENV !== 'production') {
    app.use('/dev', devRouter(fakeProvider));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
