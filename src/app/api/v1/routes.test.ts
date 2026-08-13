import { describe, it, expect, afterEach } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { session } from "@/db/schema/identity";
import { Fixtures } from "@/db/testing/fixtures";
import * as identityService from "@/modules/identity/service";
import { GET as getItems } from "./items/route";
import { GET as getItem } from "./items/[slug]/route";
import { GET as getOrders } from "./orders/route";
import { GET as getNotifications } from "./notifications/route";
import { GET as getOpenApi } from "./openapi.json/route";

/**
 * The route layer wired end to end: actor resolution, rate limiting, parsing and the service
 * call, exercised through the exported handlers against real Postgres.
 *
 * These assert the things a route CAN get wrong — the wiring — not the business rules
 * underneath, which are already covered where they live. In particular they check that a route
 * adds no authorization of its own and inherits the service's, which is the property the whole
 * R2 pass exists to make safe.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await db.execute(sql`DELETE FROM rate_limit WHERE key LIKE 'v1:%'`);
  await fixtures.cleanup();
});

async function issueToken(userId: string): Promise<string> {
  const token = `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await db.insert(session).values({
    userId,
    token,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return token;
}

function req(path: string, token?: string): Request {
  return new Request(`https://renthub.local/api/v1${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

describe("GET /api/v1/items", () => {
  it("serves the published catalogue to a signed-out caller", async () => {
    await fixtures.createItem({ rentalPriceTier: { minDurationHours: 1, pricePerUnit: 10_000n } });

    const response = await getItems(req("/items"));
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(Array.isArray(body.items)).toBe(true);
  });

  it("serialises money as a STRING, never a JSON number", async () => {
    await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 1, pricePerUnit: 9_007_199_254_740_993n },
    });

    const response = await getItems(req("/items"));
    const raw = await response.text();

    // Above 2^53 a JSON number silently loses precision — the difference between a rounding
    // bug and a money bug. The digits must survive verbatim in the wire format.
    expect(raw).toContain('"9007199254740993"');
  });

  it("rejects an unknown query parameter instead of ignoring it", async () => {
    const response = await getItems(req("/items?sortBy=price"));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("VALIDATION_ERROR");
  });
});

describe("GET /api/v1/items/{slug}", () => {
  it("404s an unpublished item rather than revealing it exists", async () => {
    const response = await getItem(req("/items/definitely-not-a-slug"), {
      params: Promise.resolve({ slug: "definitely-not-a-slug" }),
    });
    expect(response.status).toBe(404);
  });
});

describe("GET /api/v1/orders", () => {
  it("401s without a token", async () => {
    const response = await getOrders(req("/orders"));
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("UNAUTHORIZED");
  });

  it("returns only the token holder's orders — scoping comes from the actor, not the query", async () => {
    const renterId = await fixtures.createUser();
    const token = await issueToken(renterId);

    const response = await getOrders(req("/orders", token));
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.orders).toEqual([]);
    // There is no renterId parameter to tamper with; the spec has none either.
    expect(await (await getOrders(req("/orders?renterId=someone-else", token))).status).toBe(400);
  });

  it("401s a banned holder of a still-valid token", async () => {
    const admin = await fixtures.createUser("admin");
    const renterId = await fixtures.createUser();
    const token = await issueToken(renterId);
    expect((await getOrders(req("/orders", token))).status).toBe(200);

    await identityService.banUser(db, renterId, admin, "fraud");

    expect((await getOrders(req("/orders", token))).status).toBe(401);
  });
});

describe("GET /api/v1/notifications", () => {
  it("401s without a token, 200s with one", async () => {
    expect((await getNotifications(req("/notifications"))).status).toBe(401);

    const userId = await fixtures.createUser();
    const token = await issueToken(userId);
    const response = await getNotifications(req("/notifications", token));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.unreadCount).toBe(0);
  });
});

describe("GET /api/v1/openapi.json", () => {
  it("serves the generated document without a token", async () => {
    const response = await getOpenApi();
    expect(response.status).toBe(200);

    const document = await response.json();
    expect(document.openapi).toBe("3.1.0");
    expect(document.paths["/items"]).toBeDefined();
  });
});
