import { createApp } from './app';
import { loadConfig, loadDotEnv } from './config/env';
import { logger, setLogLevel } from './config/logger';
import { createPool } from './db/pool';
import { FakePaymentProvider } from './providers/fake-provider';

loadDotEnv();
const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

const pool = createPool(config.DATABASE_URL);
const provider = new FakePaymentProvider({
  webhookUrl: `${config.PUBLIC_BASE_URL}/webhooks/fake-provider`,
  webhookSecret: config.WEBHOOK_SECRET,
  deliveryDelayMs: config.FAKE_PROVIDER_DELAY_MS,
  autoDeliver: true,
});

const app = createApp({ pool, provider, fakeProvider: provider, config });
const server = app.listen(config.PORT, () => {
  logger.info('server_started', { port: config.PORT, env: config.NODE_ENV });
});

/** Graceful shutdown: stop accepting requests, finish the current ones, close the DB pool. */
function shutdown(signal: string) {
  logger.info('shutdown_started', { signal });
  provider.stop();
  server.close(() => {
    pool.end().finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
