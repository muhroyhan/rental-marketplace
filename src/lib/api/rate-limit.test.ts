import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { Fixtures } from "@/db/testing/fixtures";
import { RateLimitError } from "@/lib/errors";
import type { ApiActor } from "./actor";
import { V1_RATE_LIMITS, consumeRateLimit, enforceRateLimit, rateLimitKey } from "./rate-limit";

/**
 * Fase 15 — the `/api/v1` limiter, against the real Postgres table it counts in.
 *
 * Better Auth's own limiter covers `/api/auth/*` and is configured separately in `lib/auth.ts`;
 * these tests are about the routes it never sees, which is R3's actual priority list.
 */
const fixtures = new Fixtures();

/** Keys are namespaced per test run so a leftover row cannot make the next run start mid-window. */
function uniqueKey(label: string): string {
  return `test:${label}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

beforeEach(async () => {
  await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE 'test:%'`);
});
afterEach(async () => {
  await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE 'test:%'`);
  await fixtures.cleanup();
});

describe("consumeRateLimit — checkout is the tightest bucket (R3.1)", () => {
  it("allows exactly `max` requests and trips on the next one", async () => {
    const rule = V1_RATE_LIMITS.checkout;
    const key = uniqueKey("checkout");

    // checkout is max 5 per 60s — the strictest rule, because a checkout takes real
    // reservation holds for 2 hours before any payment.
    for (let i = 1; i <= rule.max; i += 1) {
      const result = await consumeRateLimit(key, rule);
      expect(result.allowed, `request ${i} of ${rule.max} should be allowed`).toBe(true);
    }

    const overBudget = await consumeRateLimit(key, rule);
    expect(overBudget.allowed).toBe(false);
    expect(overBudget.retryAfterSeconds).toBeGreaterThan(0);
    expect(overBudget.retryAfterSeconds).toBeLessThanOrEqual(rule.window);
  });

  it("stays tripped for the rest of the window, then resets", async () => {
    const rule = { window: 60, max: 2 };
    const key = uniqueKey("window");
    const start = Date.now();

    expect((await consumeRateLimit(key, rule, start)).allowed).toBe(true);
    expect((await consumeRateLimit(key, rule, start + 100)).allowed).toBe(true);
    expect((await consumeRateLimit(key, rule, start + 200)).allowed).toBe(false);

    // Still inside the window a moment before it closes.
    expect((await consumeRateLimit(key, rule, start + 59_000)).allowed).toBe(false);

    // Past it: the window is measured from the FIRST request, so this is a fresh budget.
    expect((await consumeRateLimit(key, rule, start + 61_000)).allowed).toBe(true);
  });

  it("counts concurrent requests exactly once each — the check and increment are one statement", async () => {
    const rule = { window: 60, max: 5 };
    const key = uniqueKey("concurrent");

    // A read-then-write limiter lets all ten observe the same pre-increment count and pass.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => consumeRateLimit(key, rule)),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(results.filter((r) => !r.allowed)).toHaveLength(5);
  });

  it("keeps separate buckets per rule and per key", async () => {
    const rule = { window: 60, max: 1 };
    const a = uniqueKey("a");
    const b = uniqueKey("b");

    expect((await consumeRateLimit(a, rule)).allowed).toBe(true);
    expect((await consumeRateLimit(a, rule)).allowed).toBe(false);
    // A different key is untouched — one abusive caller does not spend anyone else's budget.
    expect((await consumeRateLimit(b, rule)).allowed).toBe(true);
  });
});

describe("rateLimitKey — per-session first, per-IP as the fallback", () => {
  const req = (ip?: string) =>
    new Request("https://renthub.local/api/v1/search", {
      headers: ip ? { "x-forwarded-for": ip } : {},
    });

  const actor: ApiActor = { userId: "u1", role: "user", sessionId: "sess-1" };

  it("keys an authenticated caller by session, not by IP", () => {
    // Same session behind two different IPs must share one budget...
    expect(rateLimitKey("search", req("1.1.1.1"), actor)).toBe(
      rateLimitKey("search", req("2.2.2.2"), actor),
    );
    expect(rateLimitKey("search", req("1.1.1.1"), actor)).toContain("session:sess-1");
  });

  it("keys an anonymous caller by IP", () => {
    expect(rateLimitKey("search", req("1.1.1.1"), null)).toContain("ip:1.1.1.1");
    // ...and two different anonymous IPs must NOT share one.
    expect(rateLimitKey("search", req("1.1.1.1"), null)).not.toBe(
      rateLimitKey("search", req("2.2.2.2"), null),
    );
  });

  it("takes the leftmost entry of a forwarded chain", () => {
    const chained = new Request("https://renthub.local/api/v1/search", {
      headers: { "x-forwarded-for": "9.9.9.9, 10.0.0.1, 10.0.0.2" },
    });
    expect(rateLimitKey("search", chained, null)).toContain("ip:9.9.9.9");
  });

  it("separates buckets so a search flood cannot exhaust the read budget", () => {
    expect(rateLimitKey("search", req("1.1.1.1"), actor)).not.toBe(
      rateLimitKey("read", req("1.1.1.1"), actor),
    );
  });
});

describe("enforceRateLimit", () => {
  it("throws RateLimitError carrying a Retry-After budget", async () => {
    const actor: ApiActor = {
      userId: "u2",
      role: "user",
      sessionId: `sess-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    };
    const req = new Request("https://renthub.local/api/v1/search");

    // `search` is 30/60s; spend the budget, then the next call must throw.
    for (let i = 0; i < V1_RATE_LIMITS.search.max; i += 1) {
      await enforceRateLimit("search", req, actor);
    }

    await expect(enforceRateLimit("search", req, actor)).rejects.toThrow(RateLimitError);

    try {
      await enforceRateLimit("search", req, actor);
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitError);
      expect((error as RateLimitError).retryAfterSeconds).toBeGreaterThan(0);
    } finally {
      await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE ${`v1:search:session:${actor.sessionId}`}`);
    }
  });
});
