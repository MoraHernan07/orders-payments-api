// Test defaults. Real environment variables (for example in CI) take precedence.
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
process.env.TEST_DATABASE_URL ??= 'postgres://app:app@localhost:5432/orders_test';
process.env.WEBHOOK_SECRET ??= 'test_webhook_secret_not_for_production';
