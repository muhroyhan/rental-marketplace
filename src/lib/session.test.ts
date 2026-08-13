import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { session } from "@/db/schema/identity";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError } from "@/lib/errors";
import * as identityService from "@/modules/identity/service";

/**
 * Q3.3 — `user_ban` used to be write-only: `banUser` inserted rows that nothing ever read, so
 * a banned user kept every capability they had before.
 *
 * Only the two edges of the real `requireSession` are faked here (the request headers and
 * Better Auth's session lookup). The ban check itself runs for real, against real Postgres —
 * faking that would test the mock instead of the gate.
 */
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const currentSession = vi.hoisted(() => ({ value: null as { user: { id: string } } | null }));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => currentSession.value } },
}));

const { getSession, requireSession } = await import("./session");

const fixtures = new Fixtures();
beforeEach(() => {
  currentSession.value = null;
});
afterEach(async () => {
  await fixtures.cleanup();
});

async function seedAdmin(): Promise<string> {
  return fixtures.createUser("admin");
}

describe("requireSession — ban enforcement (Q3.3)", () => {
  it("accepts a signed-in user who is not banned", async () => {
    const userId = await fixtures.createUser();
    currentSession.value = { user: { id: userId } };

    const result = await requireSession();
    expect(result.user.id).toBe(userId);
  });

  it("rejects a user with an active ban", async () => {
    const admin = await seedAdmin();
    const userId = await fixtures.createUser();
    currentSession.value = { user: { id: userId } };

    // Sanity: the gate is open before the ban.
    await expect(requireSession()).resolves.toBeTruthy();

    await identityService.banUser(db, userId, admin, "fraud");

    await expect(requireSession()).rejects.toThrow(UnauthorizedError);
  });

  it("a session issued before the ban stops working — the credential is not the authority", async () => {
    const admin = await seedAdmin();
    const userId = await fixtures.createUser();

    // A live session row, exactly as sign-in would have written it.
    const token = `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await db.insert(session).values({
      userId,
      token,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    currentSession.value = { user: { id: userId } };
    await expect(requireSession()).resolves.toBeTruthy();

    await identityService.banUser(db, userId, admin, "fraud");

    // Two independent things must both hold: the stored session is gone...
    const rows = await db.select({ id: session.id }).from(session).where(eq(session.userId, userId));
    expect(rows).toHaveLength(0);

    // ...and a request still carrying the old credential is refused anyway. This is the case
    // deleting rows cannot catch: a request already in flight when the ban landed.
    await expect(requireSession()).rejects.toThrow(UnauthorizedError);
  });

  it("lifting a ban restores access", async () => {
    const admin = await seedAdmin();
    const userId = await fixtures.createUser();
    currentSession.value = { user: { id: userId } };

    await identityService.banUser(db, userId, admin, "mistake");
    await expect(requireSession()).rejects.toThrow(UnauthorizedError);

    // `lifted_at` is what separates a historical ban from a live one.
    await db.execute(sql`UPDATE user_ban SET lifted_at = now() WHERE user_id = ${userId}`);

    await expect(requireSession()).resolves.toBeTruthy();
  });

  it("getSession stays permissive — public pages may still read a banned user's session", async () => {
    const admin = await seedAdmin();
    const userId = await fixtures.createUser();
    currentSession.value = { user: { id: userId } };
    await identityService.banUser(db, userId, admin, "fraud");

    // Deliberate: `getSession` feeds public catalogue rendering, where the worst a banned user
    // can do is look. Every action goes through `requireSession`.
    await expect(getSession()).resolves.toBeTruthy();
  });
});
