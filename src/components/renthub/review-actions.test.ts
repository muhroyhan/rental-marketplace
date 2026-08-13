import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { review, reviewedUser } from "@/db/schema/dispute";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { settleOrderLine } from "@/modules/order/settlement";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { getStoreRating } from "@/modules/dispute/review";

/**
 * Review actions (audit U1.5), exercised the way the order pages reach them.
 *
 * Same two properties as `party-actions.test.ts`: actor comes from the session so a
 * non-party is refused, and a double submit produces one row — here the guard is
 * `review`/`reviewed_user`'s own UNIQUE index on `order_line_id`
 * (`createReview`/`createUserReview` map its violation to `ConflictError` directly, no
 * `withSerializableRetry` wrapper needed since there is no target hold or reservation to
 * retry around). Plus the one property specific to this pair: a submitted review must
 * actually change what `getStoreRating` reports, or "connect it to discovery" would be
 * decorative.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUserId = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/session", () => ({
  requireSession: async () => {
    if (!currentUserId.value) throw new Error("test did not set a current user");
    return { user: { id: currentUserId.value } };
  },
}));

const { createReviewAction, createUserReviewAction } = await import("./review-actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUserId.value = "";
});
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `review-actions-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

/** A line driven all the way to `completed` + `settled_at` — the only status a review may be left from. */
async function seedCompletedLine() {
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

  await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(10, 12),
    destinationAddressId: addressId,
  });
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
  await db
    .update(orderLine)
    .set({ disputeWindowEndsAt: new Date(Date.now() - 60 * 60 * 1000) })
    .where(eq(orderLine.id, line.id));
  const settled = await settleOrderLine(db, { orderLineId: line.id });
  if (settled.status !== "settled") throw new Error(`seed failed: ${JSON.stringify(settled)}`);

  return { renterId, itemId, storeId: line.storeId, vendorUserId: storeRow.ownerId, orderLineId: line.id };
}

describe("createReviewAction — the renter direction (audit U1.5)", () => {
  it("lets the renter rate the item and store", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.renterId;

    const result = await createReviewAction({
      orderLineId: seeded.orderLineId,
      accuracy: 5,
      function: 4,
      communication: 5,
      comment: "Kamera mulus",
    });

    expect(result.ok).toBe(true);
    expect(await db.select().from(review).where(eq(review.orderLineId, seeded.orderLineId))).toHaveLength(1);
  });

  it("refuses the vendor and a stranger, neither writes a row", async () => {
    const seeded = await seedCompletedLine();
    const stranger = await fixtures.createUser();

    currentUserId.value = seeded.vendorUserId;
    expect(
      (await createReviewAction({ orderLineId: seeded.orderLineId, accuracy: 5, function: 5, communication: 5 })).ok,
    ).toBe(false);

    currentUserId.value = stranger;
    expect(
      (await createReviewAction({ orderLineId: seeded.orderLineId, accuracy: 5, function: 5, communication: 5 })).ok,
    ).toBe(false);

    expect(await db.select().from(review).where(eq(review.orderLineId, seeded.orderLineId))).toHaveLength(0);
  });

  it("a second review on the same line is rejected, first one survives untouched", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.renterId;

    const first = await createReviewAction({
      orderLineId: seeded.orderLineId,
      accuracy: 5,
      function: 5,
      communication: 5,
      comment: "Pertama",
    });
    expect(first.ok).toBe(true);

    const second = await createReviewAction({
      orderLineId: seeded.orderLineId,
      accuracy: 1,
      function: 1,
      communication: 1,
      comment: "Coba lagi",
    });
    expect(second.ok).toBe(false);

    const rows = await db.select().from(review).where(eq(review.orderLineId, seeded.orderLineId));
    expect(rows).toHaveLength(1);
    expect(rows[0].comment).toBe("Pertama");
  });

  it("double-submitting concurrently still lands exactly one review", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.renterId;

    const payload = { orderLineId: seeded.orderLineId, accuracy: 5, function: 5, communication: 5 };
    const [first, second] = await Promise.all([createReviewAction(payload), createReviewAction(payload)]);

    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(await db.select().from(review).where(eq(review.orderLineId, seeded.orderLineId))).toHaveLength(1);
  });

  it("getStoreRating reflects the review immediately after it lands", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.renterId;

    const before = await getStoreRating(db, seeded.storeId);
    expect(before).toEqual({ count: 0, accuracy: null, function: null, communication: null, overall: null });

    await createReviewAction({ orderLineId: seeded.orderLineId, accuracy: 5, function: 3, communication: 4 });

    const after = await getStoreRating(db, seeded.storeId);
    expect(after.count).toBe(1);
    expect(after.overall).toBeCloseTo((5 + 3 + 4) / 3);
  });
});

describe("createUserReviewAction — the vendor direction (audit U1.5)", () => {
  it("lets the vendor rate the renter", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.vendorUserId;

    const result = await createUserReviewAction({
      orderLineId: seeded.orderLineId,
      rating: 4,
      comment: "Tepat waktu",
    });

    expect(result.ok).toBe(true);
    expect(
      await db.select().from(reviewedUser).where(eq(reviewedUser.orderLineId, seeded.orderLineId)),
    ).toHaveLength(1);
  });

  it("refuses the renter and a stranger", async () => {
    const seeded = await seedCompletedLine();
    const stranger = await fixtures.createUser();

    currentUserId.value = seeded.renterId;
    expect((await createUserReviewAction({ orderLineId: seeded.orderLineId, rating: 5 })).ok).toBe(false);

    currentUserId.value = stranger;
    expect((await createUserReviewAction({ orderLineId: seeded.orderLineId, rating: 5 })).ok).toBe(false);

    expect(
      await db.select().from(reviewedUser).where(eq(reviewedUser.orderLineId, seeded.orderLineId)),
    ).toHaveLength(0);
  });

  it("double-submitting concurrently still lands exactly one rating of the renter", async () => {
    const seeded = await seedCompletedLine();
    currentUserId.value = seeded.vendorUserId;

    const payload = { orderLineId: seeded.orderLineId, rating: 4 };
    const [first, second] = await Promise.all([
      createUserReviewAction(payload),
      createUserReviewAction(payload),
    ]);

    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    expect(
      await db.select().from(reviewedUser).where(eq(reviewedUser.orderLineId, seeded.orderLineId)),
    ).toHaveLength(1);
  });
});
