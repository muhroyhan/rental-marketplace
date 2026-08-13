import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer } from "better-auth/plugins/bearer";
import { nextCookies } from "better-auth/next-js";
import { db } from "@/db/client";
import * as schema from "@/db/schema";
import { env } from "@/env";

/**
 * `user`/`session` are RentHub's own domain tables (see `src/db/schema/identity.ts`),
 * reused directly rather than duplicated — they were already shaped for Better Auth.
 * `additionalFields` is how RentHub's extra columns (`phone`, `role`, `isFullyVerified`)
 * get populated by Better Auth's own sign-up, instead of a second insert.
 *
 * Email verification stays on RentHub's own OTP-token flow
 * (`modules/identity/service.ts#requestEmailVerification`/`verifyEmail`) — Better Auth's
 * competing `emailAndPassword.requireEmailVerification`/`sendVerificationEmail` are left
 * off so there is exactly one verification mechanism, not two.
 */
export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg", schema }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  emailAndPassword: {
    enabled: true,
  },
  user: {
    additionalFields: {
      phone: { type: "string", required: false },
      phoneVerified: { type: "boolean", input: false, defaultValue: false },
      role: { type: "string", defaultValue: "user" },
      isFullyVerified: { type: "boolean", input: false, defaultValue: false },
    },
  },
  /**
   * Fase 15 — every request Better Auth handles is rate limited, backed by Postgres.
   *
   * `storage: "database"` and not the default `"memory"`: the in-memory store is per process,
   * so on Vercel each lambda instance would keep its own counter and the limit would be
   * effectively `max × instances` (review R3.2). Postgres is the only shared store this
   * project has — there is no Redis — and Better Auth's database backend implements the
   * atomic `consume` primitive, so concurrent requests cannot all pass a stale read.
   *
   * `customRules` covers R3's second priority: credential stuffing against sign-in and the
   * bearer-token issuance that Fase 15's mobile client depends on. The other R3 priorities
   * (checkout, withdrawal, search, dispute) live on `/api/v1`, which Better Auth's limiter
   * never sees — those are handled by `lib/api/rate-limit.ts`.
   */
  rateLimit: {
    enabled: true,
    storage: "database",
    window: 60,
    max: 100,
    customRules: {
      "/sign-in/email": { window: 300, max: 5 },
      "/sign-up/email": { window: 3600, max: 5 },
      "/token": { window: 300, max: 10 },
    },
  },
  /**
   * `bearer` lets a mobile client send its session token as `Authorization: Bearer <token>`
   * instead of a cookie (review R1.1). The token IS the session row, so revocation is the
   * delete that `banUser` already performs and expiry is `session.expiresAt` — no second
   * credential lifecycle to keep in step, and no way to bypass the Q3.3 ban gate.
   *
   * `nextCookies()` must stay LAST (Better Auth's own requirement).
   */
  plugins: [bearer(), nextCookies()],
});
