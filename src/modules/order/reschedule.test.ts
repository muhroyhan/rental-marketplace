import { describe, it, expect, afterEach } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { order, orderLine, rescheduleRequest } from "@/db/schema/order";
import { paymentIntent } from "@/db/schema/payment";
import { reservation } from "@/db/schema/availability";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { fromRangeLiteral, type Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { releaseExpiredHolds, blockSlot } from "@/modules/availability/service";
import { renterSpendableBalance } from "@/modules/ledger/service";
import { handlePaymentSucceededWebhook, expirePaymentIntents } from "@/modules/payment/service";
import {
  checkout,
  confirmOrder,
  declineOrder,
  renterCancel,
  previewRenterCancelRefund,
  doCompensateOrderLine,
  doTransitionOrderLine,
  doAutoCancelOrderLine,
} from "./service";
import {
  requestReschedule,
  decideReschedule,
  applyRescheduleRequest,
  expireRescheduleRequests,
  quoteReschedule,
  assertReschedulePeriod,
} from "./reschedule";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
/** Rp 100.000/day, 1-7 days. */
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

/** `now` well before every JAN() period, so lead-time and tier maths are stable. */
const NOW = new Date(Date.UTC(2025, 11, 1));

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `resched-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function vendorIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

async function seedImmediate7DaysTiers(itemId: string): Promise<void> {
  const [row] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db.insert(cancellationPolicyTier).values([
    { policyId: row.cancellationPolicyId, minHoursBeforeStart: 7 * 24, refundPercent: 100 },
    { policyId: row.cancellationPolicyId, minHoursBeforeStart: 24, refundPercent: 50 },
    { policyId: row.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 0 },
  ]);
}

/** A paid line at `awaitingConfirmation`, the earliest status a reschedule is allowed from. */
async function seedPaidLine(
  options: { quantity?: number; qty?: number; itemId?: string; from?: number; to?: number } = {},
) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId =
    options.itemId ??
    (await fixtures.createItem({
      quantity: options.quantity ?? 1,
      weightKg: 1,
      rentalPriceTier: TIER,
    }));
  await seedImmediate7DaysTiers(itemId);

  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: options.qty ?? 1,
    period: period(options.from ?? 10, options.to ?? 12),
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
  return {
    renterId,
    itemId,
    orderId: result.orderId,
    orderLineId: line.id,
    vendorUserId: await vendorIdOf(itemId),
    checkoutIntentId: result.paymentIntentId,
  };
}

/**
 * Drive a paid line to `renting`, the only status an EXTENSION is allowed from (F2).
 * Uses the real transition primitive rather than a raw UPDATE so the history stays honest.
 */
async function advanceTo(
  orderLineId: string,
  target: "outForDelivery" | "renting",
): Promise<void> {
  await db.transaction(async (tx) => {
    await doTransitionOrderLine(tx, { orderLineId, from: "awaitingConfirmation", to: "waitingForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId, from: "waitingForDelivery", to: "outForDelivery" });
    if (target === "renting") {
      await doTransitionOrderLine(tx, { orderLineId, from: "outForDelivery", to: "renting" });
    }
  });
}

const advanceToRenting = (orderLineId: string) => advanceTo(orderLineId, "renting");

async function activeReservations(itemId: string) {
  return db
    .select()
    .from(reservation)
    .where(and(eq(reservation.itemId, itemId), inArray(reservation.state, ["hold", "confirmed"])))
    .orderBy(reservation.slotIndex);
}

// ===========================================================================
// Pure policy — B2, F3, G3
// ===========================================================================

describe("repricing (B1/B2)", () => {
  const basis = {
    unitPrice: 100_000n,
    billingUnitHours: 24,
    qty: 1,
    vendorFeeRate: 0.1,
    renterFeeRate: 0.05,
  };

  it("B1: recomputes renterFee and vendorFee, not just the subtotal", () => {
    const quote = quoteReschedule({
      line: { ...basis, rentSubtotal: 200_000n, renterFee: 10_000n },
      newPeriod: period(10, 14), // 2 days -> 4 days
    });

    expect(quote.repriced.rentSubtotal).toBe(400_000n);
    expect(quote.repriced.renterFee).toBe(20_000n); // 5% of the NEW subtotal
    expect(quote.repriced.vendorFee).toBe(40_000n); // 10% of the NEW subtotal
    expect(quote.priceDelta).toBe(210_000n); // (400k+20k) - (200k+10k)
  });

  it("B2: an extension crossing into a cheaper bracket pays the cheaper of the two rates", () => {
    const cheaperLongTier = [
      { minDurationHours: 24, maxDurationHours: 168, billingUnitHours: 24, pricePerUnit: 100_000n },
      { minDurationHours: 169, maxDurationHours: null, billingUnitHours: 24, pricePerUnit: 60_000n },
    ];

    const quote = quoteReschedule({
      line: { ...basis, rentSubtotal: 200_000n, renterFee: 10_000n },
      newPeriod: period(10, 24), // 14 days -> today's 60k tier
      currentTiers: cheaperLongTier,
    });

    expect(quote.repriced.unitPrice).toBe(60_000n);
    expect(quote.repriced.rentSubtotal).toBe(840_000n); // NOT 14 x 100k = 1.4jt
  });

  it("B2: never uses a rate HIGHER than the frozen one, even if the vendor raised prices", () => {
    const dearerTier = [
      { minDurationHours: 24, maxDurationHours: null, billingUnitHours: 24, pricePerUnit: 500_000n },
    ];

    const quote = quoteReschedule({
      line: { ...basis, rentSubtotal: 200_000n, renterFee: 10_000n },
      newPeriod: period(10, 13),
      currentTiers: dearerTier,
    });

    expect(quote.repriced.unitPrice).toBe(100_000n); // frozen rate wins
  });

  it("shortening produces a negative delta", () => {
    const quote = quoteReschedule({
      line: { ...basis, rentSubtotal: 400_000n, renterFee: 20_000n },
      newPeriod: period(10, 12),
    });
    expect(quote.priceDelta).toBe(-210_000n);
  });
});

describe("period validation (F3/G3)", () => {
  const base = { current: period(10, 12), bookingType: "standard" as const, now: NOW };

  it("F3: an extension may not reach backwards past now", () => {
    expect(() =>
      assertReschedulePeriod({
        ...base,
        kind: "extend",
        current: { start: JAN(10), end: new Date(Date.UTC(2025, 10, 1)) },
        target: { start: JAN(10), end: new Date(Date.UTC(2025, 10, 20)) },
      }),
    ).toThrow(ValidationError);
  });

  it("an extension may not move the start", () => {
    expect(() =>
      assertReschedulePeriod({ ...base, kind: "extend", target: period(11, 14) }),
    ).toThrow(/waktu mulai/);
  });

  it("an extension must actually extend", () => {
    expect(() =>
      assertReschedulePeriod({ ...base, kind: "extend", target: period(10, 11) }),
    ).toThrow(/memperpanjang/);
  });

  it("a date move overlapping the current period is refused (use extend instead)", () => {
    expect(() =>
      assertReschedulePeriod({ ...base, kind: "reschedule", target: period(11, 15) }),
    ).toThrow(/beririsan/);
  });

  it("G3: a date move landing inside the dispatch window is refused", () => {
    expect(() =>
      assertReschedulePeriod({
        ...base,
        kind: "reschedule",
        now: JAN(19, 12), // 12h before the target start, standard = 24h window
        target: period(20, 22),
      }),
    ).toThrow(/terlalu dekat/);
  });

  it("accepts a clean forward move", () => {
    expect(() =>
      assertReschedulePeriod({ ...base, kind: "reschedule", target: period(20, 22) }),
    ).not.toThrow();
  });
});

// ===========================================================================
// Inventory — A1, A2, A3, E2
// ===========================================================================

describe("reschedule inventory (A1/A2/E2)", () => {
  it("A1: a qty-3 line moves ALL of its reservations, as one set", async () => {
    const seeded = await seedPaidLine({ quantity: 3, qty: 3 });
    expect(await activeReservations(seeded.itemId)).toHaveLength(3);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });
    await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });

    const rows = await activeReservations(seeded.itemId);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.state).toBe("confirmed");
      expect(fromRangeLiteral(row.period).start.toISOString()).toBe(JAN(20).toISOString());
    }

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(fromRangeLiteral(line.period).start.toISOString()).toBe(JAN(20).toISOString());
  });

  it("A2: succeeds when the target is free on ANOTHER slot — slot_index is not pinned", async () => {
    // qty 2 item. Our line holds one slot for Jan 10-12. Someone else blocks ONE slot for
    // Jan 20-22, which is where we want to move. The other slot is free.
    const seeded = await seedPaidLine({ quantity: 2 });
    const [ours] = await activeReservations(seeded.itemId);

    const blockedId = await blockSlot(db, {
      itemId: seeded.itemId,
      slotIndex: ours.slotIndex, // deliberately the slot we currently occupy
      period: period(20, 22),
    });
    fixtures.trackReservation(blockedId);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });
    await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(fromRangeLiteral(line.period).start.toISOString()).toBe(JAN(20).toISOString());

    const mine = await db
      .select()
      .from(reservation)
      .where(and(eq(reservation.orderLineId, seeded.orderLineId), eq(reservation.state, "confirmed")));
    expect(mine).toHaveLength(1);
    expect(mine[0].slotIndex).not.toBe(ours.slotIndex); // re-allocated, not pinned
  });

  it("A2: still refuses when the item genuinely has no free unit", async () => {
    const seeded = await seedPaidLine({ quantity: 1 });
    const blockedId = await blockSlot(db, {
      itemId: seeded.itemId,
      slotIndex: 0,
      period: period(20, 22),
    });
    fixtures.trackReservation(blockedId);

    await expect(
      requestReschedule(db, {
        orderLineId: seeded.orderLineId,
        renterId: seeded.renterId,
        kind: "reschedule",
        newPeriod: period(20, 22),
        now: NOW,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("E2: an extension contiguous with its own period succeeds (no self-collision)", async () => {
    const seeded = await seedPaidLine();
    await advanceToRenting(seeded.orderLineId);
    const [before] = await activeReservations(seeded.itemId);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "extend",
      newPeriod: period(10, 15), // same start, later end
      now: NOW,
    });
    await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: false,
      now: NOW,
    });

    // Declining releases the delta hold and leaves the original untouched.
    const after = await activeReservations(seeded.itemId);
    expect(after).toHaveLength(1);
    expect(fromRangeLiteral(after[0].period).end.toISOString()).toBe(JAN(12).toISOString());
    expect(after[0].id).toBe(before.id);
  });

  it("E2: an approved+paid extension widens the original reservation in place", async () => {
    const seeded = await seedPaidLine();
    await advanceToRenting(seeded.orderLineId);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "extend",
      newPeriod: period(10, 15),
      now: NOW,
    });
    expect(req.priceDelta).toBeGreaterThan(0n);

    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    expect(decided.status).toBe("awaiting_payment");
    if (decided.status !== "awaiting_payment") throw new Error("unreachable");

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: decided.paymentIntentId,
    });

    const rows = await activeReservations(seeded.itemId);
    expect(rows).toHaveLength(1);
    expect(fromRangeLiteral(rows[0].period).end.toISOString()).toBe(JAN(15).toISOString());
  });

  it("E2: only ONE request may be in flight per line", async () => {
    const seeded = await seedPaidLine({ quantity: 5 });

    await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });

    await expect(
      requestReschedule(db, {
        orderLineId: seeded.orderLineId,
        renterId: seeded.renterId,
        kind: "reschedule",
        newPeriod: period(24, 26),
        now: NOW,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("two renters racing for the same target period: exactly one wins", async () => {
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    const a = await seedPaidLine({ itemId, from: 10, to: 12 });
    const b = await seedPaidLine({ itemId, from: 14, to: 16 });

    const results = await Promise.allSettled([
      requestReschedule(db, {
        orderLineId: a.orderLineId,
        renterId: a.renterId,
        kind: "reschedule",
        newPeriod: period(20, 22),
        now: NOW,
      }),
      requestReschedule(db, {
        orderLineId: b.orderLineId,
        renterId: b.renterId,
        kind: "reschedule",
        newPeriod: period(21, 23), // overlaps A's target
        now: NOW,
      }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });
});

describe("A3 — an expired hold does not block a reschedule", () => {
  it("sweeps the stale hold for the item before judging availability", async () => {
    const seeded = await seedPaidLine({ quantity: 1 });

    // A dead hold squatting on the target period, past its expiry but not yet swept.
    const [stale] = await db
      .insert(reservation)
      .values({
        itemId: seeded.itemId,
        slotIndex: 0,
        state: "hold",
        period: "[2026-01-20 00:00+00,2026-01-22 00:00+00)",
        expiresAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      })
      .returning({ id: reservation.id });
    fixtures.trackReservation(stale.id);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });
    expect(req.rescheduleRequestId).toBeTruthy();
  });
});

// ===========================================================================
// Money — D1, D2, D3, D4, D5
// ===========================================================================

describe("reschedule money (D1/D4/D5)", () => {
  it("D1: paying the top-up APPLIES the reschedule and does not refund the renter", async () => {
    const seeded = await seedPaidLine();
    const balanceBefore = await renterSpendableBalance(db, seeded.renterId);
    const [lineBefore] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    const capturedBefore = lineBefore.capturedTotal;

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 24), // 2 days -> 4 days, costs more
      now: NOW,
    });
    expect(req.priceDelta).toBe(210_000n);

    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    if (decided.status !== "awaiting_payment") throw new Error("expected awaiting_payment");

    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: decided.paymentIntentId,
    });

    expect(outcome.status).toBe("captured");

    const [request] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.id, req.rescheduleRequestId));
    expect(request.state).toBe("applied");

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(fromRangeLiteral(line.period).start.toISOString()).toBe(JAN(20).toISOString());
    // D4: the ceiling moved with the money, by exactly the top-up.
    expect(line.capturedTotal).toBe(capturedBefore + 210_000n);
    // The renter was NOT handed their top-up back.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(balanceBefore);
  });

  it("guarded state update: a second delivery of the same payment applies nothing twice", async () => {
    const seeded = await seedPaidLine();
    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 24),
      now: NOW,
    });
    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    if (decided.status !== "awaiting_payment") throw new Error("expected awaiting_payment");

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: decided.paymentIntentId,
    });
    const [afterFirst] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));

    // A genuinely different provider event id for the same payment — the webhook_event
    // unique index does NOT dedupe this, so only the guarded UPDATE stands in the way.
    const second = await applyRescheduleRequest(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      from: ["pending", "awaitingPayment"],
    });
    expect(second.applied).toBe(false);

    const [afterSecond] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(afterSecond.capturedTotal).toBe(afterFirst.capturedTotal);
    expect(afterSecond.rentSubtotal).toBe(afterFirst.rentSubtotal);
  });

  it("D5: a shortening credits an EXACT rupiah amount, not an integer percentage", async () => {
    const seeded = await seedPaidLine({ from: 10, to: 14 }); // 4 days = 400k rent
    const balanceBefore = await renterSpendableBalance(db, seeded.renterId);

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22), // 2 days = 200k rent
      now: NOW,
    });
    expect(req.priceDelta).toBe(-210_000n);

    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    expect(decided.status).toBe("applied");
    if (decided.status !== "applied") throw new Error("unreachable");
    expect(decided.credited).toBe(210_000n);

    // Exactly the difference, to the rupiah.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(balanceBefore + 210_000n);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.refundedTotal).toBe(210_000n);
  });

  it("D4 scenario A: extend then cancel 100% returns everything actually paid", async () => {
    const seeded = await seedPaidLine();
    const balanceBefore = await renterSpendableBalance(db, seeded.renterId);
    // `outForDelivery`: extendable (F2) AND still cancellable, which is the combination
    // D4 scenario A needs. `renting` is extendable but has no edge to `cancelled` at all.
    await advanceTo(seeded.orderLineId, "outForDelivery");

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "extend",
      newPeriod: period(10, 14),
      now: NOW,
    });
    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    if (decided.status !== "awaiting_payment") throw new Error("expected awaiting_payment");
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: decided.paymentIntentId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    const totalPaid = line.capturedTotal;
    expect(totalPaid).toBeGreaterThan(0n);

    // A system auto-cancel -> §7.1 puts this at 100%, fees included.
    const result = await db.transaction((tx) =>
      doAutoCancelOrderLine(tx, {
        orderLineId: seeded.orderLineId,
        expectedStatus: "outForDelivery",
        anchor: "periodStart",
        anchorCutoff: new Date(Date.UTC(2027, 0, 1)),
        reason: "system_cancelled",
      }),
    );
    if (result.status !== "cancelled") throw new Error("expected cancelled");

    // The top-up is INSIDE the ceiling: everything the renter paid, including the
    // extension, comes back. Before D4 this refunded only the checkout figure.
    expect(result.refunded).toBe(totalPaid);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(balanceBefore + totalPaid);
  });

  it("D4 scenario B: shorten then cancel 100% never returns more than was captured", async () => {
    const seeded = await seedPaidLine({ from: 10, to: 14 });
    const balanceBefore = await renterSpendableBalance(db, seeded.renterId);

    const [beforeLine] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    const captured = beforeLine.capturedTotal;

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });
    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    if (decided.status !== "applied") throw new Error("expected applied");

    const refunded = await declineOrder(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: seeded.vendorUserId,
    });

    const totalReturned = decided.credited + refunded;
    expect(totalReturned).toBeLessThanOrEqual(captured);
    // And the renter's balance reflects exactly that, no more.
    expect((await renterSpendableBalance(db, seeded.renterId)) - balanceBefore).toBe(totalReturned);
  });
});

describe("cross-path protection (D2/D3/G1/G2)", () => {
  it("D2: an unpaid reschedule intent expiring does NOT cancel the order", async () => {
    const seeded = await seedPaidLine();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 24),
      now: NOW,
    });
    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });
    if (decided.status !== "awaiting_payment") throw new Error("expected awaiting_payment");

    // Push the intent past its deadline and run the checkout-expiry job.
    await db
      .update(paymentIntent)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(paymentIntent.id, decided.paymentIntentId));

    const expired = await expirePaymentIntents(db);
    expect(expired).toBe(0); // it is not a checkout intent

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("waitingForDelivery"); // order untouched
  });

  it("G1: expire-availability-holds leaves a reschedule target alone; its own job takes both", async () => {
    const seeded = await seedPaidLine();
    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });

    await db
      .update(reservation)
      .set({ expiresAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(reservation.rescheduleRequestId, req.rescheduleRequestId));
    await db
      .update(rescheduleRequest)
      .set({ expiresAt: new Date(Date.now() - 60 * 60 * 1000) })
      .where(eq(rescheduleRequest.id, req.rescheduleRequestId));

    await releaseExpiredHolds(db);
    const stillHeld = await db
      .select()
      .from(reservation)
      .where(eq(reservation.rescheduleRequestId, req.rescheduleRequestId));
    expect(stillHeld[0].state).toBe("hold"); // NOT swept out from under the request

    const expired = await expireRescheduleRequests(db);
    expect(expired).toBe(1);

    const [after] = await db
      .select()
      .from(reservation)
      .where(eq(reservation.rescheduleRequestId, req.rescheduleRequestId));
    expect(after.state).toBe("released");
    const [request] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.id, req.rescheduleRequestId));
    expect(request.state).toBe("expired");
  });

  it("G2: the line dying takes its pending request and target hold with it", async () => {
    const seeded = await seedPaidLine();
    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });

    await declineOrder(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: seeded.vendorUserId,
    });

    const [request] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.id, req.rescheduleRequestId));
    expect(request.state).toBe("cancelled");

    const held = await db
      .select()
      .from(reservation)
      .where(eq(reservation.rescheduleRequestId, req.rescheduleRequestId));
    expect(held[0].state).toBe("released");
  });

  it("D3: a sibling line being compensated does not kill this line's reschedule intent", async () => {
    // Two lines, one order, same cart.
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemA = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    const itemB = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await seedImmediate7DaysTiers(itemA);
    await seedImmediate7DaysTiers(itemB);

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
    const lineA = lines.find((l) => l.itemId === itemA)!;
    const lineB = lines.find((l) => l.itemId === itemB)!;

    const req = await requestReschedule(db, {
      orderLineId: lineA.id,
      renterId,
      kind: "reschedule",
      newPeriod: period(20, 24),
      now: NOW,
    });
    const decided = await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: await vendorIdOf(itemA),
      approve: true,
      now: NOW,
    });
    if (decided.status !== "awaiting_payment") throw new Error("expected awaiting_payment");

    // Line B is compensated — the OTHER line entirely.
    await db.transaction(async (tx) => {
      await doCompensateOrderLine(tx, lineB.id);
    });

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, decided.paymentIntentId));
    expect(intent.state).toBe("pending"); // still payable

    const [request] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.id, req.rescheduleRequestId));
    expect(request.state).toBe("awaitingPayment");
  });
});

// ===========================================================================
// F1 — the refund-tier reset exploit
// ===========================================================================

describe("F1 — rescheduling does not reset the refund tier", () => {
  it("a 0%-tier cancellation stays 0% after moving three months out", async () => {
    const seeded = await seedPaidLine({ from: 10, to: 12 });

    // 12 hours before the ORIGINAL start: Immediate 7 Days puts this at 0%.
    const justBeforeStart = new Date(JAN(10).getTime() - 12 * 60 * 60 * 1000);

    const previewBefore = await previewRenterCancelRefund(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: justBeforeStart,
    });
    expect(previewBefore.refundPercent).toBe(0);

    // Move far into the future — the classic exploit.
    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: { start: new Date(Date.UTC(2026, 3, 10)), end: new Date(Date.UTC(2026, 3, 12)) },
      now: NOW,
    });
    await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(fromRangeLiteral(line.period).start.toISOString()).toBe(
      new Date(Date.UTC(2026, 3, 10)).toISOString(),
    );
    // The anchor did NOT follow the period.
    expect(line.refundAnchorAt.toISOString()).toBe(JAN(10).toISOString());

    const previewAfter = await previewRenterCancelRefund(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: justBeforeStart,
    });
    expect(previewAfter.refundPercent).toBe(0);

    const [beforeCancel] = await db
      .select()
      .from(orderLine)
      .where(eq(orderLine.id, seeded.orderLineId));

    const refunded = await renterCancel(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: justBeforeStart,
    });

    /**
     * The 0% tier applies to the RENT. Plan §7.1's absolute rules are separate and still
     * hold: the deposit always returns, delivery returns while no courier is booked, and
     * the service fee is only forfeited once the vendor has confirmed (this line never got
     * that far). So "0% tier" is not "zero rupiah" — what matters is that none of the RENT
     * came back, which is precisely what the exploit was trying to buy.
     */
    expect(refunded).toBe(beforeCancel.renterFee + beforeCancel.deliveryFee);
    expect(refunded).toBeLessThan(beforeCancel.rentSubtotal);
  });
});

// ===========================================================================
// C1/C2 — promo is never re-derived by a reschedule
// ===========================================================================

describe("C1/C2 — a reschedule never re-validates or re-allocates the frozen promo", () => {
  it("the quote is computed on GROSS rent; the line's frozen discount is untouched", async () => {
    const seeded = await seedPaidLine({ from: 10, to: 12 });
    const [before] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));

    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 24),
      now: NOW,
    });
    await decideReschedule(db, {
      rescheduleRequestId: req.rescheduleRequestId,
      vendorUserId: seeded.vendorUserId,
      approve: true,
      now: NOW,
    });

    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(after.promoDiscount).toBe(before.promoDiscount);
    expect(after.promoDiscountBornByPlatform).toBe(before.promoDiscountBornByPlatform);

    const [orderRow] = await db.select().from(order).where(eq(order.id, seeded.orderId));
    expect(orderRow.promoDiscount).toBe(0n); // untouched by the reschedule
  });
});

describe("authorization", () => {
  it("a renter cannot reschedule someone else's line", async () => {
    const seeded = await seedPaidLine();
    const stranger = await fixtures.createUser();

    await expect(
      requestReschedule(db, {
        orderLineId: seeded.orderLineId,
        renterId: stranger,
        kind: "reschedule",
        newPeriod: period(20, 22),
        now: NOW,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("a vendor cannot decide a request for a store they do not own", async () => {
    const seeded = await seedPaidLine();
    const req = await requestReschedule(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      kind: "reschedule",
      newPeriod: period(20, 22),
      now: NOW,
    });
    const impostor = await fixtures.createUser();

    await expect(
      decideReschedule(db, {
        rescheduleRequestId: req.rescheduleRequestId,
        vendorUserId: impostor,
        approve: true,
        now: NOW,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });
});
