import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { order, orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { debtClaim } from "@/db/schema/payment";
import { promoCodeUsage } from "@/db/schema/promo";
import { reservation } from "@/db/schema/availability";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, IllegalTransitionError, UnauthorizedError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine, applyPromoToCart } from "@/modules/cart/service";
import { renterSpendableBalance, accountBalance } from "@/modules/ledger/service";
import { settleOrderLine } from "./settlement";
import { addHours as addHoursTest } from "@/lib/time";
import { MockGateway } from "@/integrations/payment/gateway";
import { handlePaymentSucceededWebhook, requestGatewayCharge } from "@/modules/payment/service";
import {
  checkout,
  doTransitionOrderLine,
  confirmOrder,
  declineOrder,
  leaveStore,
  outForDelivery,
  inspectAndFinish,
  renterCancel,
  previewRenterCancelRefund,
} from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `vendor-ops-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function vendorIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

async function cancellationPolicyIdOf(itemId: string): Promise<string> {
  const [row] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  return row.cancellationPolicyId;
}

/** Seed §7.1's Immediate 7 Days tier matrix onto an item's frozen policy for refund-percent tests. */
async function seedImmediate7DaysTiers(itemId: string): Promise<void> {
  const policyId = await cancellationPolicyIdOf(itemId);
  await db.insert(cancellationPolicyTier).values([
    { policyId, minHoursBeforeStart: 7 * 24, refundPercent: 100 },
    { policyId, minHoursBeforeStart: 24, refundPercent: 50 },
    { policyId, minHoursBeforeStart: 0, refundPercent: 0 },
  ]);
}

/** Renter with a paid order sitting at `awaitingConfirmation`, ready for vendor action. */
async function seedAwaitingConfirmation(options: { quantity?: number; deposit?: bigint; periodFromDay?: number } = {}) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: options.quantity ?? 1,
    deposit: options.deposit ?? 0n,
    weightKg: 1,
    rentalPriceTier: TIER,
  });
  await seedImmediate7DaysTiers(itemId);

  const fromDay = options.periodFromDay ?? 1;
  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(fromDay, fromDay + 2),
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
  const vendorUserId = await vendorIdOf(itemId);

  return { renterId, cartId, itemId, addressId, vendorUserId, orderLineId: line.id, ...result };
}

describe("confirmOrder (plan §9: awaitingConfirmation -> waitingForDelivery|waitingForPickup)", () => {
  it("moves to waitingForDelivery when the line has a delivery group (current cart model)", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("waitingForDelivery");
  });

  it("does NOT touch the reservation — it is already confirmed by Fase 5's payment webhook (A7)", async () => {
    const seeded = await seedAwaitingConfirmation();
    const [before] = await db.select().from(reservation).where(eq(reservation.itemId, seeded.itemId));
    expect(before.state).toBe("confirmed");

    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const [after] = await db.select().from(reservation).where(eq(reservation.itemId, seeded.itemId));
    expect(after.state).toBe("confirmed");
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime()); // untouched
  });

  it("rejects a vendor who does not own the store (authorization, not assumed from middleware)", async () => {
    const seeded = await seedAwaitingConfirmation();
    const impostor = await fixtures.createUser();

    await expect(
      confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: impostor }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("rejects confirming a line that is not in awaitingConfirmation (guarded UPDATE, D1)", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    await expect(
      confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
    ).rejects.toThrow(ConflictError);
  });

  it("records the transition in order_line_status_history", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const history = await db
      .select()
      .from(orderLineStatusHistory)
      .where(eq(orderLineStatusHistory.orderLineId, seeded.orderLineId));

    const last = history[history.length - 1];
    expect(last.fromStatus).toBe("awaitingConfirmation");
    expect(last.toStatus).toBe("waitingForDelivery");
    expect(last.reason).toBe("vendor_confirmed");
  });
});

describe("declineOrder (plan §7.1: 100% refund including every fee)", () => {
  it("transitions to declined and refunds the full captured amount", async () => {
    const seeded = await seedAwaitingConfirmation({ deposit: 150_000n });

    const refunded = await declineOrder(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: seeded.vendorUserId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("declined");
    expect(line.cancelReason).toBe("vendor_declined");
    expect(refunded).toBe(line.capturedTotal);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(line.capturedTotal);
  });

  it("releases the reservation — the rental will not happen", async () => {
    const seeded = await seedAwaitingConfirmation();
    await declineOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const [res] = await db.select().from(reservation).where(eq(reservation.itemId, seeded.itemId));
    expect(res.state).toBe("released");
  });

  it("rejects a vendor who does not own the store", async () => {
    const seeded = await seedAwaitingConfirmation();
    const impostor = await fixtures.createUser();
    await expect(
      declineOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: impostor }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("rejects declining a line already confirmed", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await expect(
      declineOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("outForDelivery (waitingForDelivery -> outForDelivery, pure transition)", () => {
  it("moves the line forward once confirmed", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("outForDelivery");
  });

  it("rejects dispatching a line still awaiting confirmation", async () => {
    const seeded = await seedAwaitingConfirmation();
    await expect(
      outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("leaveStore (waitingForPickup -> renting, direct hand-over)", () => {
  it("moves the line to renting", async () => {
    const seeded = await seedAwaitingConfirmation();
    // The current cart model always attaches a delivery group (Fase 4 requires a
    // destination address on every line), so `waitingForPickup` is not reachable through
    // `confirmOrder` yet — set it directly to exercise `leaveStore`'s own guard in
    // isolation, same spirit as unit-testing a pure transition.
    await db.update(orderLine).set({ status: "waitingForPickup" }).where(eq(orderLine.id, seeded.orderLineId));

    await leaveStore(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("renting");
  });

  it("rejects leaveStore from waitingForDelivery — pickup and delivery paths do not cross", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    await expect(
      leaveStore(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("inspectAndFinish (renting -> returned; completion is the settlement job's, C1a)", () => {
  async function advanceToRenting(seeded: { orderLineId: string; vendorUserId: string }) {
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    // outForDelivery -> renting is courier-driven (Fase 7/8) — advance with the raw
    // primitive to simulate it, exactly as documented in policy.ts.
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "outForDelivery", to: "renting" }),
    );
  }

  it("stops at `returned` and opens the dispute window, rather than completing", async () => {
    const seeded = await seedAwaitingConfirmation();
    await advanceToRenting(seeded);

    const result = await inspectAndFinish(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: seeded.vendorUserId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    // Fase 8 review C1: completing here left the 72-hour dispute window with no state to
    // live in, since a dispute may only be opened from `returned`.
    expect(line.status).toBe("returned");
    expect(line.disputeWindowEndsAt?.getTime()).toBe(result.disputeWindowEndsAt.getTime());
    expect(line.settledAt).toBeNull();

    const history = await db
      .select()
      .from(orderLineStatusHistory)
      .where(eq(orderLineStatusHistory.orderLineId, seeded.orderLineId));
    const transitions = history.map((h) => `${h.fromStatus}->${h.toStatus}`);
    expect(transitions).toContain("renting->returned");
    expect(transitions).not.toContain("returned->completed");
  });

  it("does NOT release vendor_pending — that stays until the dispute window passes (Fase 8 scope)", async () => {
    const seeded = await seedAwaitingConfirmation({ deposit: 100_000n });
    await advanceToRenting(seeded);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    const beforePending = await accountBalance(db, "vendor_pending", line.storeId);
    const beforeAvailable = await accountBalance(db, "vendor_available", line.storeId);

    await inspectAndFinish(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    expect(await accountBalance(db, "vendor_pending", line.storeId)).toBe(beforePending);
    expect(await accountBalance(db, "vendor_available", line.storeId)).toBe(beforeAvailable);
  });

  it("rejects finishing a line still renting-not-yet-returned in one illegal jump", async () => {
    const seeded = await seedAwaitingConfirmation();
    await expect(
      inspectAndFinish(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
    ).rejects.toThrow(ConflictError);
  });

  it("the promo usage stays `reserved` until settlement, not merely until inspection", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    await seedImmediate7DaysTiers(itemId);
    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 3), destinationAddressId: addressId });
    await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    const vendorUserId = await vendorIdOf(itemId);
    const seeded = { orderLineId: line.id, vendorUserId };

    let [usage] = await db.select().from(promoCodeUsage).where(eq(promoCodeUsage.promoCodeId, promoCodeId));
    expect(usage.state).toBe("reserved");

    await advanceToRenting(seeded);
    const { disputeWindowEndsAt } = await inspectAndFinish(db, seeded);

    // Inspection alone is no longer "final" — the dispute window is still open.
    [usage] = await db.select().from(promoCodeUsage).where(eq(promoCodeUsage.promoCodeId, promoCodeId));
    expect(usage.state).toBe("reserved");

    // Settlement is what makes it final, for the promo and the money alike.
    await settleOrderLine(db, {
      orderLineId: seeded.orderLineId,
      now: addHoursTest(disputeWindowEndsAt, 1),
    });

    [usage] = await db.select().from(promoCodeUsage).where(eq(promoCodeUsage.promoCodeId, promoCodeId));
    expect(usage.state).toBe("consumed");
  });
});

describe("renterCancel (plan §7.1, refund per the FROZEN cancellation_policy_tier)", () => {
  /**
   * Regression: `refundOrderLine` computes its reversal from `orderLine.capturedTotal` — the
   * frozen CEILING snapshot at checkout — with no check that any money was actually
   * captured. A line cancelled while still `awaitingPayment` has never had a
   * `payment_capture` ledger transaction posted (`checkout` only posts a `balance_hold`;
   * `handlePaymentSucceededWebhook` is what posts the capture, and it always moves the line
   * OFF `awaitingPayment` in the same step). Without this guard, cancelling an unpaid order
   * credited `renter_balance` with real rupiah for a payment that never happened — confirmed
   * empirically before this fix landed. `doAutoCancelOrderLine` (the system auto-cancel
   * path) already guards the identical situation with `orderHasCapture`; this mirrors it.
   */
  it("refunds nothing for a line cancelled before any payment was captured", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    await seedImmediate7DaysTiers(itemId);
    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    expect(line.status).toBe("awaitingPayment"); // no payment webhook fired yet
    expect(line.capturedTotal).toBeGreaterThan(0n); // the ceiling IS populated at checkout

    const balanceBefore = await renterSpendableBalance(db, renterId);
    const refunded = await renterCancel(db, { orderLineId: line.id, renterId, now: JAN(1) });
    const balanceAfter = await renterSpendableBalance(db, renterId);

    expect(refunded).toBe(0n);
    expect(balanceAfter).toBe(balanceBefore); // no money materialised from nothing

    const [cancelledLine] = await db.select().from(orderLine).where(eq(orderLine.id, line.id));
    expect(cancelledLine.status).toBe("cancelled"); // still cancels — just without a phantom refund

    // The hold is still released — an unpaid order the renter abandons must free the slot
    // immediately, same as if payment had expired.
    const [reservationRow] = await db
      .select()
      .from(reservation)
      .where(eq(reservation.itemId, itemId));
    expect(reservationRow.state).toBe("released");
  });

  it("100% refund well within the tier's full-refund window", async () => {
    const seeded = await seedAwaitingConfirmation({ deposit: 50_000n, periodFromDay: 10 });

    const refunded = await renterCancel(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: JAN(1), // 9 days before the 10th -> Immediate 7 Days' 100% tier
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("cancelled");
    expect(line.cancelReason).toBe("renter_cancelled");
    expect(refunded).toBe(line.capturedTotal);
  });

  it("forfeits the 5% service fee once the vendor has confirmed, but still returns the rent", async () => {
    const seeded = await seedAwaitingConfirmation({ periodFromDay: 10 }); // far enough for a 100% rent tier
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const refunded = await renterCancel(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: JAN(1), // > 7 days before the 10th -> Immediate 7 Days' 100% rent tier
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(refunded).toBe(line.capturedTotal - line.renterFee);
  });

  it("follows the tier's 50% window", async () => {
    const seeded = await seedAwaitingConfirmation({ periodFromDay: 10 });
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });

    const refunded = await renterCancel(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: JAN(8), // 48h before the 10th -> between 24h and 7 days -> 50%
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    // 50% of rent+deposit+delivery portion, minus the forfeited service fee.
    const expectedRentPortion = (line.rentSubtotal * 50n) / 100n;
    expect(refunded).toBe(expectedRentPortion + line.depositTotal + line.deliveryFee);
  });

  it("rejects cancelling once the rental has actually started", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "outForDelivery", to: "renting" }),
    );

    // Genuinely illegal, not a race — asserted statically, no DB round trip wasted.
    await expect(
      renterCancel(db, { orderLineId: seeded.orderLineId, renterId: seeded.renterId }),
    ).rejects.toThrow(IllegalTransitionError);
  });

  it("rejects a renter cancelling someone else's order", async () => {
    const seeded = await seedAwaitingConfirmation();
    const impostor = await fixtures.createUser();
    await expect(
      renterCancel(db, { orderLineId: seeded.orderLineId, renterId: impostor }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("releases the reservation on cancel", async () => {
    const seeded = await seedAwaitingConfirmation();
    await renterCancel(db, { orderLineId: seeded.orderLineId, renterId: seeded.renterId });

    const [res] = await db.select().from(reservation).where(eq(reservation.itemId, seeded.itemId));
    expect(res.state).toBe("released");
  });

  it("does not touch an already-settled debt claim (review E2/E3 — debt stays settled)", async () => {
    const seeded = await seedAwaitingConfirmation({ deposit: 20_000n, periodFromDay: 10 });
    // Simulate a debt that was settled at payment time (Fase 5's design: debt settles
    // unconditionally at payment success, independent of the order's later fate).
    const debtId = await fixtures.createDebtClaim(seeded.renterId, 30_000n);
    await db.update(debtClaim).set({ state: "settled", attachedOrderId: seeded.orderId }).where(eq(debtClaim.id, debtId));

    const balanceBefore = await renterSpendableBalance(db, seeded.renterId);
    await renterCancel(db, { orderLineId: seeded.orderLineId, renterId: seeded.renterId, now: JAN(1) });
    const balanceAfter = await renterSpendableBalance(db, seeded.renterId);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    // Balance moves by exactly the line's refund — the settled debt is untouched.
    expect(balanceAfter - balanceBefore).toBe(line.capturedTotal);

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.id, debtId));
    expect(claim.state).toBe("settled");
  });
});

describe("E2E happy path — signup to completed (DoD)", () => {
  it("runs the full path: checkout -> pay -> confirm -> dispatch -> deliver -> inspect & finish", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ deposit: 100_000n, weightKg: 1, rentalPriceTier: TIER });
    await seedImmediate7DaysTiers(itemId);
    const vendorUserId = await vendorIdOf(itemId);

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 3), destinationAddressId: addressId });

    const checkoutResult = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(checkoutResult.orderId);

    const gateway = new MockGateway();
    await requestGatewayCharge(db, gateway, checkoutResult.paymentIntentId);

    const webhookOutcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: checkoutResult.paymentIntentId,
    });
    expect(webhookOutcome.status).toBe("captured");

    const [afterPay] = await db.select().from(orderLine).where(eq(orderLine.orderId, checkoutResult.orderId));
    expect(afterPay.status).toBe("awaitingConfirmation");

    await confirmOrder(db, { orderLineId: afterPay.id, vendorUserId });
    await outForDelivery(db, { orderLineId: afterPay.id, vendorUserId });
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, { orderLineId: afterPay.id, from: "outForDelivery", to: "renting" }),
    );
    const { disputeWindowEndsAt } = await inspectAndFinish(db, { orderLineId: afterPay.id, vendorUserId });

    // Inspection leaves the line at `returned` so the dispute window has somewhere to
    // live (C1a); the settlement job is what completes it once the window closes.
    const [inspected] = await db.select().from(orderLine).where(eq(orderLine.id, afterPay.id));
    expect(inspected.status).toBe("returned");

    await settleOrderLine(db, {
      orderLineId: afterPay.id,
      now: addHoursTest(disputeWindowEndsAt, 1),
    });

    const [final] = await db.select().from(orderLine).where(eq(orderLine.id, afterPay.id));
    expect(final.status).toBe("completed");

    // Full transition trail exists, in order.
    const history = await db
      .select()
      .from(orderLineStatusHistory)
      .where(eq(orderLineStatusHistory.orderLineId, afterPay.id))
      .orderBy(orderLineStatusHistory.createdAt);
    expect(history.map((h) => h.toStatus)).toEqual([
      "awaitingPayment",
      "awaitingConfirmation",
      "waitingForDelivery",
      "outForDelivery",
      "renting",
      "returned",
      "completed",
    ]);

    // Money captured, and settlement has moved the vendor's cut from held to withdrawable.
    const [orderRow] = await db.select().from(order).where(eq(order.id, checkoutResult.orderId));
    expect(orderRow.capturedTotal).toBe(final.capturedTotal);
    expect(await accountBalance(db, "vendor_pending", final.storeId)).toBe(0n);
    // Negative on a liability account = we owe the store this much (see the ledger's
    // sign convention) — the whole point of the release.
    expect(await accountBalance(db, "vendor_available", final.storeId)).toBeLessThan(0n);
  });
});

describe("previewRenterCancelRefund — must match what renterCancel actually credits (UI plan §12)", () => {
  it("matches exactly with no promo involved", async () => {
    const seeded = await seedAwaitingConfirmation({ deposit: 50_000n, periodFromDay: 10 });

    const preview = await previewRenterCancelRefund(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: JAN(1),
    });
    const refunded = await renterCancel(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
      now: JAN(1),
    });

    expect(preview.total).toBe(refunded);
  });

  /**
   * The case `computeRefund` alone gets wrong (see `previewRenterCancelRefund`'s doc
   * comment): its `.total` field ignores promo entirely and would overstate the refund by
   * exactly the discount. This proves the preview does NOT reproduce that overstatement.
   */
  it("matches exactly when a promo discount is on the line — the case computeRefund alone overstates", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ deposit: 20_000n, weightKg: 1, rentalPriceTier: TIER });
    await seedImmediate7DaysTiers(itemId);
    const promoCodeId = await fixtures.createPromoCode({ value: 50_000n, type: "fixed" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });
    await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    expect(line.promoDiscount).toBeGreaterThan(0n); // sanity: the promo actually landed here

    const preview = await previewRenterCancelRefund(db, { orderLineId: line.id, renterId, now: JAN(1) });
    const refunded = await renterCancel(db, { orderLineId: line.id, renterId, now: JAN(1) });

    expect(preview.total).toBe(refunded);
    // Not a coincidental match — the promo-blind sum of the itemised fields overstates it.
    const promoBlindTotal =
      preview.rentRefund + preview.renterFeeRefund + preview.deliveryRefund + preview.depositRefund;
    expect(preview.total).toBeLessThan(promoBlindTotal);
    expect(promoBlindTotal - preview.total).toBe(line.promoDiscount);
  });

  it("previews zero for a line cancelled before any payment was captured", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));

    const preview = await previewRenterCancelRefund(db, { orderLineId: line.id, renterId, now: JAN(1) });
    expect(preview.total).toBe(0n);

    const refunded = await renterCancel(db, { orderLineId: line.id, renterId, now: JAN(1) });
    expect(preview.total).toBe(refunded);
  });

  it("previews zero once the rental has actually started — the cancel window is closed", async () => {
    const seeded = await seedAwaitingConfirmation();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, { orderLineId: seeded.orderLineId, from: "outForDelivery", to: "renting" }),
    );

    const preview = await previewRenterCancelRefund(db, {
      orderLineId: seeded.orderLineId,
      renterId: seeded.renterId,
    });
    expect(preview.total).toBe(0n);

    await expect(
      renterCancel(db, { orderLineId: seeded.orderLineId, renterId: seeded.renterId }),
    ).rejects.toThrow(IllegalTransitionError);
  });

  it("rejects previewing an order line that belongs to someone else", async () => {
    const seeded = await seedAwaitingConfirmation();
    const impostor = await fixtures.createUser();
    await expect(
      previewRenterCancelRefund(db, { orderLineId: seeded.orderLineId, renterId: impostor }),
    ).rejects.toThrow(UnauthorizedError);
  });
});
