import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { addDays } from "@/lib/time";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { settleOrderLine } from "@/modules/order/settlement";
import { createReview, createUserReview, getStoreRating, getReviewForLine, getUserReviewForLine } from "./review";
import { REVIEW_WINDOW_DAYS } from "./policy";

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
  const id = `review-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

const GOOD = { accuracy: 5, function: 4, communication: 5 };

/** A line driven all the way to `completed` + `settled_at`, which is what opens the window. */
async function seedCompletedLine(options: { settle?: boolean } = {}) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });

  const [policyRow] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db
    .insert(cancellationPolicyTier)
    .values([{ policyId: policyRow.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 }]);

  await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, line.storeId));

  await db.transaction(async (tx) => {
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "awaitingConfirmation", to: "waitingForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "waitingForDelivery", to: "outForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "outForDelivery", to: "renting" });
  });
  await inspectAndFinish(db, { orderLineId: line.id, vendorUserId: storeRow.ownerId });

  if (options.settle !== false) {
    await db
      .update(orderLine)
      .set({ disputeWindowEndsAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(orderLine.id, line.id));
    const settled = await settleOrderLine(db, { orderLineId: line.id });
    if (settled.status !== "settled") throw new Error(`seed failed: ${JSON.stringify(settled)}`);
  }

  return {
    renterId,
    itemId,
    storeId: line.storeId,
    vendorUserId: storeRow.ownerId,
    orderLineId: line.id,
  };
}

describe("createReview (§8 point 11)", () => {
  it("the renter may rate a completed line on all three axes", async () => {
    const seeded = await seedCompletedLine();

    const id = await createReview(db, {
      orderLineId: seeded.orderLineId,
      reviewerId: seeded.renterId,
      ...GOOD,
      comment: "Kamera mulus, vendor responsif",
    });
    expect(id).toBeTruthy();

    const stored = await getReviewForLine(db, seeded.orderLineId);
    expect(stored).toMatchObject({ accuracy: 5, function: 4, communication: 5, itemId: seeded.itemId });
  });

  it("one review per order line — the second is refused by the DB, not by a racy check", async () => {
    const seeded = await seedCompletedLine();
    await createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD });

    await expect(
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD }),
    ).rejects.toThrow(ConflictError);
  });

  it("two simultaneous submits still produce exactly one review", async () => {
    const seeded = await seedCompletedLine();

    const results = await Promise.allSettled([
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD }),
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("refuses before the line is completed", async () => {
    const seeded = await seedCompletedLine({ settle: false });

    await expect(
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD }),
    ).rejects.toThrow(/completed/);
  });

  it("refuses after the 30-day window", async () => {
    const seeded = await seedCompletedLine();
    const tooLate = addDays(new Date(), REVIEW_WINDOW_DAYS + 1);

    await expect(
      createReview(db, {
        orderLineId: seeded.orderLineId,
        reviewerId: seeded.renterId,
        ...GOOD,
        now: tooLate,
      }),
    ).rejects.toThrow(/30 hari/);
  });

  it("refuses a reviewer who is not the renter of the line", async () => {
    const seeded = await seedCompletedLine();
    const stranger = await fixtures.createUser();

    await expect(
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: stranger, ...GOOD }),
    ).rejects.toThrow(UnauthorizedError);
    // Not even the vendor — that is the other table's job.
    await expect(
      createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.vendorUserId, ...GOOD }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("rejects out-of-range ratings before touching the database", async () => {
    const seeded = await seedCompletedLine();

    for (const bad of [0, 6, -1, 2.5]) {
      await expect(
        createReview(db, {
          orderLineId: seeded.orderLineId,
          reviewerId: seeded.renterId,
          accuracy: bad,
          function: 5,
          communication: 5,
        }),
      ).rejects.toThrow(ValidationError);
    }
    expect(await getReviewForLine(db, seeded.orderLineId)).toBeNull();
  });
});

describe("createUserReview (the vendor's direction)", () => {
  it("the vendor may rate the renter, once", async () => {
    const seeded = await seedCompletedLine();

    await createUserReview(db, {
      orderLineId: seeded.orderLineId,
      reviewerId: seeded.vendorUserId,
      rating: 4,
      comment: "Barang dikembalikan tepat waktu",
    });

    await expect(
      createUserReview(db, {
        orderLineId: seeded.orderLineId,
        reviewerId: seeded.vendorUserId,
        rating: 4,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("the renter cannot use the vendor's direction", async () => {
    const seeded = await seedCompletedLine();

    await expect(
      createUserReview(db, {
        orderLineId: seeded.orderLineId,
        reviewerId: seeded.renterId,
        rating: 5,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("both directions coexist on one line", async () => {
    const seeded = await seedCompletedLine();

    await createReview(db, { orderLineId: seeded.orderLineId, reviewerId: seeded.renterId, ...GOOD });
    await createUserReview(db, {
      orderLineId: seeded.orderLineId,
      reviewerId: seeded.vendorUserId,
      rating: 5,
    });

    expect(await getReviewForLine(db, seeded.orderLineId)).not.toBeNull();
  });

  it("getUserReviewForLine — null before, the row after (audit U1.5's vendor-side read)", async () => {
    const seeded = await seedCompletedLine();

    expect(await getUserReviewForLine(db, seeded.orderLineId)).toBeNull();

    await createUserReview(db, {
      orderLineId: seeded.orderLineId,
      reviewerId: seeded.vendorUserId,
      rating: 4,
      comment: "Barang dikembalikan tepat waktu",
    });

    const stored = await getUserReviewForLine(db, seeded.orderLineId);
    expect(stored).toMatchObject({ rating: 4, comment: "Barang dikembalikan tepat waktu" });
  });
});

describe("getStoreRating", () => {
  it("returns nulls rather than a fake zero for a store with no reviews", async () => {
    const seeded = await seedCompletedLine();
    expect(await getStoreRating(db, seeded.storeId)).toEqual({
      count: 0,
      accuracy: null,
      function: null,
      communication: null,
      overall: null,
    });
  });

  it("averages the three axes once a review exists", async () => {
    const seeded = await seedCompletedLine();
    await createReview(db, {
      orderLineId: seeded.orderLineId,
      reviewerId: seeded.renterId,
      accuracy: 5,
      function: 4,
      communication: 3,
    });

    const rating = await getStoreRating(db, seeded.storeId);
    expect(rating.count).toBe(1);
    expect(rating.accuracy).toBe(5);
    expect(rating.overall).toBeCloseTo(4);
  });
});
