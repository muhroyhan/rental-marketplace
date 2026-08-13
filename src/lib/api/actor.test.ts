import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { session } from "@/db/schema/identity";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError } from "@/lib/errors";
import * as identityService from "@/modules/identity/service";
import { resolveApiActor, resolveOptionalApiActor } from "./actor";

/**
 * Fase 15 — `resolveApiActor` against real sessions in real Postgres.
 *
 * Nothing is mocked here on purpose. The whole point of choosing `bearer` over a JWT (review
 * R1.1) was that revocation and expiry stay properties of the `session` row rather than of a
 * signature, and that is only demonstrable by moving the actual row.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

function bearerRequest(token: string): Request {
  return new Request("https://renthub.local/api/v1/orders", {
    headers: { authorization: `Bearer ${token}` },
  });
}

/** A live session row for `userId`, exactly as sign-in would have written it. */
async function issueToken(userId: string, expiresAt = new Date(Date.now() + 86_400_000)) {
  const token = `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await db.insert(session).values({ userId, token, expiresAt });
  return token;
}

describe("resolveApiActor", () => {
  it("resolves a valid token to its user", async () => {
    const userId = await fixtures.createUser();
    const token = await issueToken(userId);

    const actor = await resolveApiActor(bearerRequest(token));

    expect(actor.userId).toBe(userId);
    expect(actor.role).toBe("user");
    expect(actor.sessionId).toBeTruthy();
  });

  it("carries the admin role through", async () => {
    const adminId = await fixtures.createUser("admin");
    const token = await issueToken(adminId);

    const actor = await resolveApiActor(bearerRequest(token));
    expect(actor.role).toBe("admin");
  });

  it("refuses a missing Authorization header", async () => {
    const req = new Request("https://renthub.local/api/v1/orders");
    await expect(resolveApiActor(req)).rejects.toThrow(UnauthorizedError);
  });

  it("refuses a token that was never issued", async () => {
    await expect(resolveApiActor(bearerRequest("not-a-real-token"))).rejects.toThrow(
      UnauthorizedError,
    );
  });

  it("refuses an EXPIRED token", async () => {
    const userId = await fixtures.createUser();
    const token = await issueToken(userId, new Date(Date.now() - 60_000));

    await expect(resolveApiActor(bearerRequest(token))).rejects.toThrow(UnauthorizedError);
  });

  it("refuses a BANNED user, even though the token itself is still valid", async () => {
    const admin = await fixtures.createUser("admin");
    const userId = await fixtures.createUser();
    const token = await issueToken(userId);

    // Valid before the ban.
    await expect(resolveApiActor(bearerRequest(token))).resolves.toBeTruthy();

    await identityService.banUser(db, userId, admin, "fraud");

    // Two independent reasons this now fails, and both must hold: `banUser` deletes the
    // session rows...
    const rows = await db.select({ id: session.id }).from(session).where(eq(session.userId, userId));
    expect(rows).toHaveLength(0);

    // ...and the ban check refuses the caller regardless. This is the Q3.3 gate reaching the
    // API surface — a stateless JWT would have sailed straight past it.
    await expect(resolveApiActor(bearerRequest(token))).rejects.toThrow(UnauthorizedError);
  });

  it("refuses a banned user whose session row somehow survived", async () => {
    const admin = await fixtures.createUser("admin");
    const userId = await fixtures.createUser();
    await identityService.banUser(db, userId, admin, "fraud");

    // Re-issue a token AFTER the ban — the row sweep cannot help here, so only the ban check
    // stands between this caller and the API.
    const token = await issueToken(userId);
    await expect(resolveApiActor(bearerRequest(token))).rejects.toThrow(UnauthorizedError);
  });
});

describe("resolveOptionalApiActor", () => {
  it("returns null when no token is presented", async () => {
    const req = new Request("https://renthub.local/api/v1/items");
    await expect(resolveOptionalApiActor(req)).resolves.toBeNull();
  });

  it("still resolves a valid token", async () => {
    const userId = await fixtures.createUser();
    const token = await issueToken(userId);

    const actor = await resolveOptionalApiActor(bearerRequest(token));
    expect(actor?.userId).toBe(userId);
  });

  it("does NOT downgrade a banned caller to anonymous", async () => {
    const admin = await fixtures.createUser("admin");
    const userId = await fixtures.createUser();
    await identityService.banUser(db, userId, admin, "fraud");
    const token = await issueToken(userId);

    // Returning `null` here would hand a banned user the public endpoint they were refused.
    await expect(resolveOptionalApiActor(bearerRequest(token))).rejects.toThrow(UnauthorizedError);
  });
});
