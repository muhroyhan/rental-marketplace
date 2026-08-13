import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  /**
   * Unset in every real deployment — the driver's own default (10) is right for one app
   * instance against a real Postgres. E2E sets this explicitly (`e2e/support/environment.ts`)
   * because the whole suite's concurrency (every Playwright worker, plus the single `next dev`
   * process serving all of them) funnels through this one pool; at the default size it
   * under-provisions the moment local worker count exceeds 10, queueing queries behind each
   * other and manifesting as assertion timeouts that look like unrelated flakes.
   */
  DATABASE_POOL_MAX: z.coerce.number().int().positive().optional(),
  BETTER_AUTH_SECRET: z.string().min(1),
  BETTER_AUTH_URL: z.string().url(),
  APP_URL: z.string().url(),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /**
   * Absent by default — `modules/delivery` falls back to the mock provider (plan §2's
   * "sandbox kalau gratis" rule) whenever this is unset, which is every environment this
   * project runs in unless someone deliberately provisions a Biteship sandbox key.
   */
  BITESHIP_API_KEY: z.string().optional(),
  BITESHIP_BASE_URL: z.string().url().default("https://api.biteship.com/v1"),
  /**
   * Shared secret `/api/webhooks/courier` requires callers to present. Optional for the
   * same reason `BITESHIP_API_KEY` is: with the mock driver there is no real courier to
   * call in, so there is nothing to authenticate. Set it in any deployment that has a real
   * Biteship key — once set, an unauthenticated callback is refused (see
   * `modules/delivery/webhook-auth.ts`).
   */
  BITESHIP_WEBHOOK_TOKEN: z.string().optional(),
  /**
   * Absent by default — `modules/notification` falls back to `LogChannel` (console log,
   * no outbound call) whenever either is unset, same "sandbox kalau gratis" rule as
   * Biteship above. Never commit real values (§0's anonymization rules).
   */
  WHATSAPP_ACCESS_TOKEN: z.string().optional(),
  WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
  WHATSAPP_API_BASE_URL: z.string().url().default("https://graph.facebook.com/v21.0"),
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().email().default("notifications@renthub.local"),
});

export const env = envSchema.parse(process.env);
