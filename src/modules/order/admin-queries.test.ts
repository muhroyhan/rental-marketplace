import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { orderLine } from "@/db/schema/order";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import {
  getOrderForAdmin,
  listOrdersForAdmin,
  countOrderLinesByStatus,
  getGmvSummary,
} from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (d: number) => new Date(Date.UTC(2026, 0, d));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `admin-q-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function seedPaidOrder() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
  await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });

  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  return { renterId, orderId: result.orderId, orderLineId: line.id, capturedTotal: result.capturedTotal };
}

describe("getOrderForAdmin", () => {
  it("returns the order with renter identity, without an ownership filter", async () => {
    const seeded = await seedPaidOrder();
    const found = await getOrderForAdmin(db, seeded.orderId);
    expect(found).not.toBeNull();
    expect(found!.renterId).toBe(seeded.renterId);
    expect(found!.renterEmail).toContain("@renthub.local");
    expect(found!.aggregateStatus).toBe("awaitingConfirmation");
    expect(found!.lines).toHaveLength(1);
  });

  it("returns null for a missing order", async () => {
    expect(await getOrderForAdmin(db, "does-not-exist")).toBeNull();
  });
});

describe("listOrdersForAdmin", () => {
  it("lists across renters, and filters by aggregate status", async () => {
    const a = await seedPaidOrder();
    const b = await seedPaidOrder();

    const { orders } = await listOrdersForAdmin(db, { status: "awaitingConfirmation", limit: 100 });
    const ids = orders.map((o) => o.id);
    expect(ids).toContain(a.orderId);
    expect(ids).toContain(b.orderId);

    const { orders: none } = await listOrdersForAdmin(db, { status: "completed", limit: 100 });
    expect(none.map((o) => o.id)).not.toContain(a.orderId);
  });

  it("filters by date range", async () => {
    const seeded = await seedPaidOrder();
    const farFuture = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

    const { orders: tooLate } = await listOrdersForAdmin(db, { from: farFuture, limit: 100 });
    expect(tooLate.map((o) => o.id)).not.toContain(seeded.orderId);

    const { orders: included } = await listOrdersForAdmin(db, {
      from: new Date(Date.now() - 60_000),
      limit: 100,
    });
    expect(included.map((o) => o.id)).toContain(seeded.orderId);
  });
});

describe("countOrderLinesByStatus", () => {
  it("counts non-terminal lines, keyed by status", async () => {
    const before = await countOrderLinesByStatus(db);
    await seedPaidOrder();
    const after = await countOrderLinesByStatus(db);

    expect((after.awaitingConfirmation ?? 0) - (before.awaitingConfirmation ?? 0)).toBe(1);
  });
});

describe("getGmvSummary", () => {
  it("sums capturedTotal across orders and counts them", async () => {
    const before = await getGmvSummary(db);
    const seeded = await seedPaidOrder();
    const after = await getGmvSummary(db);

    expect(after.allTime - before.allTime).toBe(seeded.capturedTotal);
    expect(after.orderCount - before.orderCount).toBe(1);
    expect(after.last30Days).toBeGreaterThanOrEqual(seeded.capturedTotal);
  });
});
