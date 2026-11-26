import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  WEBHOOK_SECRET: z.string().min(16, 'WEBHOOK_SECRET must be at least 16 characters'),
  PUBLIC_BASE_URL: z.url().default('http://localhost:3000'),
  FAKE_PROVIDER_DELAY_MS: z.coerce.number().int().nonnegative().default(1500),
  LOG_LEVEL: z.enum(['info', 'silent']).default('info'),
});

export type Config = z.infer<typeof EnvSchema>;

/** Loads `.env` if present. Real environment variables always win. */
export function loadDotEnv(file = '.env'): void {
  try {
    process.loadEnvFile(file);
  } catch {
    // No .env file: rely on variables already set (CI, Docker, cloud).
  }
}

/** Validates the environment once at startup and fails fast if anything is wrong. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
