import { describe, it, expect, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { shipment } from "@/db/schema/delivery";
import { orderLine } from "@/db/schema/order";
import { Fixtures } from "@/db/testing/fixtures";
import { addCartLine } from "@/modules/cart/service";
import { checkout, confirmOrder, outForDelivery } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { createShipmentForOrderLine } from "@/modules/delivery/service";
import { MockDeliveryProvider } from "@/modules/delivery/adapters/mock";
import { findLinesDeliveredByCourier, startRenting } from "@/modules/order/status-sync";
import {
  assertCourierWebhookAuthorized,
  COURIER_WEBHOOK_TOKEN_HEADER,
} from "@/modules/delivery/webhook-auth";
import { UnauthorizedError } from "@/lib/errors";
import { store, item } from "@/db/schema/catalog";
import { POST } from "./route";

/**
 * Audit U1.9 — `handleDeliveryWebhook` was complete and had no route, so a real courier
 * callback had nowhere to land and only `/dev/simulator` (disabled in production) could
 * advance a shipment.
 *
 * These exercise the wiring the route owns: auth, body parsing, and that a valid callback
 * reaches the service and moves the real order forward. The service's own rules
 * (idempotency, monotonic status) are already covered in `modules/delivery/service.test.ts`.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

let eventCounter = 0;

function webhookRequest(body: unknown, token?: string): Request {
  return new Request("https://renthub.local/api/webhooks/courier", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { [COURIER_WEBHOOK_TOKEN_HEADER]: token } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** A paid, vendor-confirmed line that has been dispatched and has a live shipment. */
async function seedDispatchedShipment() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    weightKg: 1,
    bookingType: "instant",
    rentalPriceTier: { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n },
  });

  const [itemRow] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, itemRow.storeId));

  const rentalPeriod = { start: new Date(Date.now() - 3_600_000), end: new Date(Date.now() + 86_400_000) };
  await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: rentalPeriod,
    destinationAddressId: addressId,
  });

  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  eventCounter += 1;
  const paymentEventId = `courier-route-pay-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(paymentEventId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: paymentEventId,
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  await confirmOrder(db, { orderLineId: line.id, vendorUserId: storeRow.ownerId });
  await outForDelivery(db, { orderLineId: line.id, vendorUserId: storeRow.ownerId });

  const created = await createShipmentForOrderLine(
    db,
    {
      orderLineId: line.id,
      origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 1,
      volumeM3: 0.01,
      itemDescription: "Barang",
      itemValue: 100_000n,
    },
    new MockDeliveryProvider(),
  );

  return { orderLineId: line.id, ...created };
}

describe("assertCourierWebhookAuthorized (audit U1.9)", () => {
  it("accepts anything when no secret is configured — the mock-driver default", () => {
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}), undefined)).not.toThrow();
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}), "")).not.toThrow();
  });

  it("rejects a missing token once a secret IS configured", () => {
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}), "s3cret")).toThrow(
      UnauthorizedError,
    );
  });

  it("rejects a wrong token, including one that only shares a prefix", () => {
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}, "wrong"), "s3cret")).toThrow(
      UnauthorizedError,
    );
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}, "s3cre7"), "s3cret")).toThrow(
      UnauthorizedError,
    );
    // Same prefix, different length — the branch that would throw inside `timingSafeEqual`
    // if the length were not compared first.
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}, "s3cretX"), "s3cret")).toThrow(
      UnauthorizedError,
    );
  });

  it("accepts the exact token", () => {
    expect(() => assertCourierWebhookAuthorized(webhookRequest({}, "s3cret"), "s3cret")).not.toThrow();
  });
});

describe("POST /api/webhooks/courier (audit U1.9)", () => {
  it("rejects a body that is not JSON", async () => {
    const response = await POST(webhookRequest("not json at all"));
    expect(response.status).toBe(400);
  });

  it("rejects a body missing the provider reference", async () => {
    const response = await POST(webhookRequest({ rawStatus: "delivered" }));
    expect(response.status).toBe(400);
  });

  it("returns 400, not 500, for a provider reference that matches no shipment", async () => {
    eventCounter += 1;
    const reference = `ghost-ref-${Date.now()}-${eventCounter}`;
    fixtures.trackWebhookEvent(`${reference}:delivered`);

    const response = await POST(
      webhookRequest({ provider: "biteship", providerReference: reference, rawStatus: "delivered" }),
    );
    expect(response.status).toBe(400);
  });

  it("a valid callback advances the shipment and lets the job move the order line to `renting`", async () => {
    const seeded = await seedDispatchedShipment();
    fixtures.trackWebhookEvent(`${seeded.providerReference}:delivered`);

    const response = await POST(
      webhookRequest({
        provider: "mock",
        providerReference: seeded.providerReference,
        rawStatus: "delivered",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "updated", changed: true });

    const [shipmentRow] = await db.select().from(shipment).where(eq(shipment.id, seeded.shipmentId));
    expect(shipmentRow.status).toBe("delivered");

    // Fase 7's boundary is preserved: the webhook moves the SHIPMENT, the job moves the
    // ORDER LINE. This is the transition that was unreachable in production without a route.
    const [stillDispatched] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(stillDispatched.status).toBe("outForDelivery");

    expect(await findLinesDeliveredByCourier(db)).toContain(seeded.orderLineId);

    await startRenting(db, { orderLineId: seeded.orderLineId, trigger: "courier" });
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("renting");
  });

  it("returns 401 — not 400, not 500 — when a configured secret is not presented", async () => {
    // The route reads the secret through `assertCourierWebhookAuthorized`'s env default, so
    // the only honest way to exercise its 401 branch is to import it with the env set. Real
    // module, real guard, no mock standing in for the thing under test.
    const previous = process.env.BITESHIP_WEBHOOK_TOKEN;
    process.env.BITESHIP_WEBHOOK_TOKEN = "s3cret-for-route-test";
    vi.resetModules();
    try {
      const { POST: guardedPost } = await import("./route");

      const unauthenticated = await guardedPost(
        webhookRequest({ provider: "mock", providerReference: "whatever", rawStatus: "delivered" }),
      );
      expect(unauthenticated.status).toBe(401);

      const wrongToken = await guardedPost(
        webhookRequest(
          { provider: "mock", providerReference: "whatever", rawStatus: "delivered" },
          "not-the-secret",
        ),
      );
      expect(wrongToken.status).toBe(401);

      // And the body is never even parsed on the rejected path — a bad token short-circuits
      // ahead of the JSON parse, so malformed input from an unauthenticated caller is still
      // a 401 rather than leaking a 400 that confirms the endpoint exists.
      const malformed = await guardedPost(webhookRequest("not json at all"));
      expect(malformed.status).toBe(401);
    } finally {
      if (previous === undefined) delete process.env.BITESHIP_WEBHOOK_TOKEN;
      else process.env.BITESHIP_WEBHOOK_TOKEN = previous;
      vi.resetModules();
    }
  });

  it("is idempotent — a repeated callback reports `duplicate` and changes nothing", async () => {
    const seeded = await seedDispatchedShipment();
    fixtures.trackWebhookEvent(`${seeded.providerReference}:delivered`);

    const body = {
      provider: "mock" as const,
      providerReference: seeded.providerReference,
      rawStatus: "delivered",
    };
    expect((await POST(webhookRequest(body))).status).toBe(200);
    const second = await POST(webhookRequest(body));

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: "duplicate" });
  });
});
