import 'dotenv/config';
import { z } from 'zod';

const ConfigSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.string().default('info'),
  APP_BASE_URL: z.string().url(),

  DRY_RUN_DEFAULT: z.coerce.boolean().default(true),

  DATABASE_URL: z.string().min(1),

  SESSION_SECRET: z.string().min(32),
  WEBHOOK_SHARED_SECRET: z.string().min(32),

  BOBERDOO_BASE_URL: z.string().url(),
  BOBERDOO_API_KEY: z.string().min(1),
  BOBERDOO_POLL_INTERVAL_SECONDS: z.coerce.number().default(60),

  FUEGO_BASE_URL: z.string().url().default('https://fuegoleads.leadportal.com'),
  FUEGO_USERNAME: z.string().min(1),
  FUEGO_PASSWORD: z.string().min(1),

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_SECURE: z.coerce.boolean().default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.string().optional(),
  ALERT_EMAIL_RECIPIENTS: z.string().optional(),

  SLACK_WEBHOOK_URL: z.string().optional(),

  PLAYWRIGHT_HEADLESS: z.coerce.boolean().default(true),
  PLAYWRIGHT_USER_DATA_DIR: z.string().default('/var/lib/convertiq-sync/playwright'),
  VENDOR_ACTION_MAX_RETRIES: z.coerce.number().default(10),
  VENDOR_ACTION_RETRY_BACKOFF_SECONDS: z.coerce.number().default(15),
});

export type Config = z.infer<typeof ConfigSchema>;

let cached: Config | null = null;

export function getConfig(): Config {
  if (cached) return cached;
  const parsed = ConfigSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}
