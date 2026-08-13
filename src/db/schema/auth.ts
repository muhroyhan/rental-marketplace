import { pgTable, text, timestamp, integer, bigint, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";
import { user } from "./identity";

/**
 * Better Auth's own internal tables — not part of RentHub's domain model (unlike `user`/
 * `session` in `identity.ts`, which Better Auth writes into directly via `additionalFields`,
 * see `src/lib/auth.ts`). Shape generated with `npx @better-auth/cli generate` against that
 * config, then reformatted to match this repo's column conventions (`createId`, `timestamptz`)
 * — the columns and constraints themselves are the CLI's, not guessed.
 */

/** Credential/OAuth account storage. Distinct from the pre-existing, now-dormant `oauth_account` table. */
export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("account_user_id_idx").on(table.userId)],
);

/**
 * Backing store for Better Auth's rate limiter (`rateLimit.storage: "database"`, Fase 15).
 *
 * Required because the default in-memory store is per process and the deploy target is
 * serverless — each instance would keep its own counter (review R3.2). The model name Better
 * Auth looks up is `rateLimit`, so the export name below is load-bearing, not cosmetic.
 *
 * `lastRequest` is epoch milliseconds, not a timestamp: the limiter does integer arithmetic
 * on it (`now - lastRequest > windowMs`) rather than date comparison.
 */
export const rateLimit = pgTable(
  "rate_limit",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    key: text("key").notNull(),
    count: integer("count").notNull().default(0),
    lastRequest: bigint("last_request", { mode: "number" }).notNull().default(0),
  },
  /**
   * UNIQUE, not a plain index: `lib/api/rate-limit.ts` counts with a single atomic
   * `INSERT … ON CONFLICT (key) DO UPDATE`, which needs the constraint to exist. It also stops
   * two concurrent first-hits from inserting two rows for one key, which would silently double
   * the effective limit.
   */
  (table) => [uniqueIndex("rate_limit_key_unique").on(table.key)],
);

/** Generic token store for Better Auth's own plugins. Unused by any enabled plugin in M1 — required for `drizzleAdapter` to boot regardless. */
export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);
