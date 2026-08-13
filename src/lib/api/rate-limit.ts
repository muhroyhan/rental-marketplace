import "server-only";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { createId } from "@/lib/id";
import { RateLimitError } from "@/lib/errors";
import type { ApiActor } from "./actor";

/**
 * Rate limiting for `/api/v1` (review R3).
 *
 * ## Why this exists next to Better Auth's limiter rather than instead of it
 *
 * Better Auth's limiter is invoked from inside its own request handler, so it only ever sees
 * `/api/auth/*`. It is configured in `lib/auth.ts` and covers R3's credential-stuffing
 * priority. Everything else on R3's list — checkout, withdrawal, search, dispute — lives on
 * routes Better Auth never touches, which is what this module is for. Both share one Postgres
 * table so there is a single place to inspect when a limit misbehaves.
 *
 * ## Keying: per-actor first, per-IP as the fallback
 *
 * An authenticated caller is limited by session, so one abusive client cannot exhaust the
 * quota of everyone behind the same NAT. An anonymous caller is limited by IP, which is the
 * only identity available and is also what makes token-guessing expensive. Per-IP alone would
 * punish shared egress; per-actor alone would leave the unauthenticated surface open.
 *
 * ## Window semantics
 *
 * Fixed window measured from the first request in it: the row resets once `windowMs` has
 * passed since that first hit. Deliberately NOT Better Auth's "quiet for the whole window to
 * reset" behaviour — for a mobile client polling a list endpoint, that variant never resets
 * under steady traffic and reads as an outage rather than a limit.
 */
export type RateLimitRule = { window: number; max: number };

/**
 * R3's priority order, as data.
 *
 * `checkout` is tightest for a reason that is not about CPU: checkout takes real reservation
 * holds before any payment, and `HOLD_TTL_HOURS` is 2 — so a loop can make a vendor's stock
 * unrentable for two hours for free. That is the one limit here with direct business impact.
 *
 * The mutation rules are declared now although their routes land in a later prompt; the
 * alternative is shipping those endpoints and remembering to add limits afterwards, which is
 * how endpoints end up unlimited.
 */
export const V1_RATE_LIMITS = {
  checkout: { window: 60, max: 5 },
  withdrawalRequest: { window: 300, max: 3 },
  disputeWrite: { window: 300, max: 10 },
  search: { window: 60, max: 30 },
  read: { window: 60, max: 120 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitBucket = keyof typeof V1_RATE_LIMITS;

/**
 * Best-effort client address. `x-forwarded-for` is spoofable in general, but on Vercel the
 * platform overwrites it, so the leftmost entry is the real peer there. Falls back to a
 * constant so a missing header degrades to one shared bucket rather than to no limit at all.
 */
function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return req.headers.get("x-real-ip") ?? "unknown";
}

export function rateLimitKey(
  bucket: RateLimitBucket,
  req: Request,
  actor: ApiActor | null,
): string {
  return actor ? `v1:${bucket}:session:${actor.sessionId}` : `v1:${bucket}:ip:${clientIp(req)}`;
}

/**
 * One statement, so the check and the increment cannot interleave.
 *
 * A read-then-write would let concurrent requests all observe the same pre-increment count and
 * every one of them pass — the exact failure mode that makes a limiter look like it works
 * until it is under the load it exists for. `ON CONFLICT` needs `rate_limit.key` to be UNIQUE,
 * which is why the schema declares it that way.
 */
export async function consumeRateLimit(
  key: string,
  rule: RateLimitRule,
  now: number = Date.now(),
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const windowMs = rule.window * 1000;

  const rows = await db.execute<{ count: number; last_request: string }>(sql`
    INSERT INTO rate_limit (id, key, count, last_request)
         VALUES (${createId()}, ${key}, 1, ${now})
    ON CONFLICT (key) DO UPDATE
            SET count = CASE
                          WHEN ${now} - rate_limit.last_request > ${windowMs} THEN 1
                          ELSE rate_limit.count + 1
                        END,
                last_request = CASE
                          WHEN ${now} - rate_limit.last_request > ${windowMs} THEN ${now}
                          ELSE rate_limit.last_request
                        END
      RETURNING count, last_request
  `);

  const row = rows[0];
  if (!row) return { allowed: true, retryAfterSeconds: 0 };

  const windowStart = Number(row.last_request);
  const elapsed = now - windowStart;
  const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - elapsed) / 1000));

  return { allowed: row.count <= rule.max, retryAfterSeconds };
}

/** Throws `RateLimitError` when the caller is over budget. */
export async function enforceRateLimit(
  bucket: RateLimitBucket,
  req: Request,
  actor: ApiActor | null,
): Promise<void> {
  const rule = V1_RATE_LIMITS[bucket];
  const { allowed, retryAfterSeconds } = await consumeRateLimit(rateLimitKey(bucket, req, actor), rule);
  if (!allowed) throw new RateLimitError(retryAfterSeconds);
}
