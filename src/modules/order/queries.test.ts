import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { orderLine } from "@/db/schema/order";
import { item, store } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout, confirmOrder } from "./service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import * as orderQueries from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `order-queries-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function seedPaidOrder(renterId?: string) {
  const actualRenterId = renterId ?? (await fixtures.createUser());
  const cartId = await fixtures.createCart(actualRenterId);
  const addressId = await fixtures.createUserAddress(actualRenterId);
  const itemId = await fixtures.createItem({ deposit: 10_000n, weightKg: 1, rentalPriceTier: TIER });
  await addCartLine(db, { userId: actualRenterId,
    cartId,
    itemId,
    qty: 1,
    period: period(10, 12),
    destinationAddressId: addressId,
  });
  const result = await checkout(db, { cartId, renterId: actualRenterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });
  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  return { renterId: actualRenterId, orderId: result.orderId, orderLineId: line.id, itemId };
}

describe("getOrderForRenter — ownership-checked, UI plan §12", () => {
  it("returns the order with its line, status history and derived aggregate status", async () => {
    const seeded = await seedPaidOrder();

    const found = await orderQueries.getOrderForRenter(db, {
      orderId: seeded.orderId,
      renterId: seeded.renterId,
    });

    expect(found).not.toBeNull();
    expect(found!.id).toBe(seeded.orderId);
    expect(found!.lines).toHaveLength(1);
    expect(found!.lines[0].status).toBe("awaitingConfirmation");
    expect(found!.aggregateStatus).toBe("awaitingConfirmation");
    // The webhook's own transition is in the history the query surfaces.
    expect(found!.lines[0].statusHistory.map((h) => h.toStatus)).toContain("awaitingConfirmation");
  });

  it("returns null for another renter's order — same as not-found, not a 403 that confirms existence", async () => {
    const seeded = await seedPaidOrder();
    const impostor = await fixtures.createUser();

    const found = await orderQueries.getOrderForRenter(db, {
      orderId: seeded.orderId,
      renterId: impostor,
    });
    expect(found).toBeNull();
  });

  it("returns null for an order id that does not exist", async () => {
    const renterId = await fixtures.createUser();
    const found = await orderQueries.getOrderForRenter(db, {
      orderId: "00000000-0000-0000-0000-000000000000",
      renterId,
    });
    expect(found).toBeNull();
  });

  it("aggregate status reflects the worst-status-wins rule across lines", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemA = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const itemB = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId, cartId, itemId: itemA, qty: 1, period: period(10, 12), destinationAddressId: addressId });
    await addCartLine(db, { userId: renterId, cartId, itemId: itemB, qty: 1, period: period(10, 12), destinationAddressId: addressId });

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    const lineForItemA = lines.find((line) => line.itemId === itemA)!;
    // Confirm only one of the two lines — the order should still read as awaitingConfirmation
    // for the sibling that has not moved yet, per worst-status-wins.
    const [itemRow] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemA));
    const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, itemRow.storeId));
    await confirmOrder(db, { orderLineId: lineForItemA.id, vendorUserId: storeRow.ownerId });

    const found = await orderQueries.getOrderForRenter(db, { orderId: result.orderId, renterId });
    expect(found!.aggregateStatus).toBe("awaitingConfirmation");
  });
});

describe("listOrdersForRenter", () => {
  it("lists only the renter's own orders, newest first", async () => {
    const renterId = await fixtures.createUser();
    const first = await seedPaidOrder(renterId);
    const second = await seedPaidOrder(renterId);
    const otherRenter = await seedPaidOrder();

    const { orders } = await orderQueries.listOrdersForRenter(db, { renterId, limit: 50 });
    const ids = orders.map((o) => o.id);

    expect(ids).toContain(first.orderId);
    expect(ids).toContain(second.orderId);
    expect(ids).not.toContain(otherRenter.orderId);
    // Newest first.
    expect(ids.indexOf(second.orderId)).toBeLessThan(ids.indexOf(first.orderId));
  });

  it("each summary carries its own derived aggregate status and item count", async () => {
    const seeded = await seedPaidOrder();
    const { orders } = await orderQueries.listOrdersForRenter(db, { renterId: seeded.renterId, limit: 10 });

    const summary = orders.find((o) => o.id === seeded.orderId);
    expect(summary?.aggregateStatus).toBe("awaitingConfirmation");
    expect(summary?.itemCount).toBe(1);
    expect(summary?.firstItemName).toBe("Fixture Item");
  });

  it("returns an empty page for a renter with no orders", async () => {
    const renterId = await fixtures.createUser();
    const { orders, nextCursor } = await orderQueries.listOrdersForRenter(db, { renterId });
    expect(orders).toEqual([]);
    expect(nextCursor).toBeNull();
  });
});

async function vendorIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

describe("listOrderLinesForVendor — joined through store.ownerId, UI plan §13", () => {
  it("lists only lines belonging to the vendor's own store", async () => {
    const seeded = await seedPaidOrder();
    const vendorUserId = await vendorIdOf(seeded.itemId);
    const otherVendorOrder = await seedPaidOrder();

    const { lines } = await orderQueries.listOrderLinesForVendor(db, { vendorUserId, limit: 50 });
    const ids = lines.map((l) => l.id);

    expect(ids).toContain(seeded.orderLineId);
    expect(ids).not.toContain(otherVendorOrder.orderLineId);
  });

  it("filters by status when given", async () => {
    const seeded = await seedPaidOrder();
    const vendorUserId = await vendorIdOf(seeded.itemId);

    const matching = await orderQueries.listOrderLinesForVendor(db, {
      vendorUserId,
      status: "awaitingConfirmation",
      limit: 50,
    });
    expect(matching.lines.map((l) => l.id)).toContain(seeded.orderLineId);

    const nonMatching = await orderQueries.listOrderLinesForVendor(db, {
      vendorUserId,
      status: "renting",
      limit: 50,
    });
    expect(nonMatching.lines.map((l) => l.id)).not.toContain(seeded.orderLineId);
  });

  it("returns an empty page for a vendor with no order lines", async () => {
    const vendorUserId = await fixtures.createUser();
    const { lines, nextCursor } = await orderQueries.listOrderLinesForVendor(db, { vendorUserId });
    expect(lines).toEqual([]);
    expect(nextCursor).toBeNull();
  });
});

describe("getOrderLineForVendor — ownership-checked single line read, UI plan §13", () => {
  it("returns the line with renter/store detail for its own vendor", async () => {
    const seeded = await seedPaidOrder();
    const vendorUserId = await vendorIdOf(seeded.itemId);

    const found = await orderQueries.getOrderLineForVendor(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId,
    });

    expect(found).not.toBeNull();
    expect(found!.id).toBe(seeded.orderLineId);
    expect(found!.status).toBe("awaitingConfirmation");
    expect(found!.statusHistory.length).toBeGreaterThan(0);
  });

  it("returns null for another vendor's order line — same as not-found, not a 403 that confirms existence", async () => {
    const seeded = await seedPaidOrder();
    const impostor = await fixtures.createUser();

    const found = await orderQueries.getOrderLineForVendor(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: impostor,
    });
    expect(found).toBeNull();
  });

  it("returns null for an order line id that does not exist", async () => {
    const vendorUserId = await fixtures.createUser();
    const found = await orderQueries.getOrderLineForVendor(db, {
      orderLineId: "00000000-0000-0000-0000-000000000000",
      vendorUserId,
    });
    expect(found).toBeNull();
  });
});
