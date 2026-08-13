import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store } from "@/db/schema/catalog";
import { user } from "@/db/schema/identity";
import { orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { ledgerTransaction } from "@/db/schema/ledger";
import { debtClaim } from "@/db/schema/payment";
import { reservation } from "@/db/schema/availability";
import { shipment } from "@/db/schema/delivery";
import { Fixtures } from "@/db/testing/fixtures";
import { addHours, fromJakarta } from "@/lib/time";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { createStore } from "@/modules/catalog/service";
import * as identityService from "@/modules/identity/service";
import {
  accountBalance,
  capturedForOrder,
  renterSpendableBalance,
} from "@/modules/ledger/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { createShipmentForOrderLine, handleDeliveryWebhook } from "@/modules/delivery/service";
import { MockDeliveryProvider } from "@/modules/delivery/adapters/mock";
import { BiteshipProvider } from "@/modules/delivery/adapters/biteship";
import { simulateShipmentStatus } from "@/modules/delivery/simulator";
import {
  checkout,
  confirmOrder,
  doTransitionOrderLine,
  inspectAndFinish,
  outForDelivery,
} from "./service";
import { runAutoCancel } from "./auto-cancel-runner";
import { findSettleableOrderLines, settleOrderLine, vendorAvailableBalance } from "./settlement";
import { chargeLateFee, findOverdueOrderLines, lateFeeKey } from "./overdue";
import { startRenting } from "./status-sync";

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
  const id = `fase8-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function vendorIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

/**
 * A paid order line sitting at `awaitingConfirmation`.
 *
 * The rental period defaults to the FUTURE on purpose. The two auto-cancel rules use
 * different anchors — `awaitingConfirmation` counts from the order, `waitingForDelivery`
 * from the rental start — so a period in the past would make a confirmed line instantly
 * breach the `waitingForDelivery` deadline and mask whether the status rule works at all.
 * Tests that need an overdue rental pass an explicit past period.
 */
async function seedPaidLine(
  options: {
    bookingType?: "instant" | "standard" | "delay";
    deposit?: bigint;
    period?: Period;
    /**
     * Put the item in an EXISTING store. `Fixtures.createItem` inserts its store row
     * directly, which bypasses `createStore` and therefore its opening hours — fine for
     * `instant`/`delay` (neither consults hours) but not for a `standard` rule that does.
     */
    storeId?: string;
  } = {},
) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    weightKg: 1,
    deposit: options.deposit ?? 0n,
    rentalPriceTier: TIER,
    bookingType: options.bookingType ?? "instant",
    storeId: options.storeId,
  });

  const rentalPeriod =
    options.period ?? { start: addHours(new Date(), 24 * 30), end: addHours(new Date(), 24 * 32) };
  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: rentalPeriod,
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
    addressId,
    orderLineId: line.id,
    storeId: line.storeId,
    vendorUserId: await vendorIdOf(itemId),
    ...result,
  };
}

describe("auto-cancel: a PAID order is refunded in full (review A1)", () => {
  it("refunds 100% before releasing anything", async () => {
    const seeded = await seedPaidLine({ deposit: 150_000n });
    const captured = await capturedForOrder(db, seeded.orderId);
    expect(captured).toBeGreaterThan(0n);

    // Instant booking: 1 hour past the order is enough.
    const summary = await runAutoCancel(db, { lane: "fast", now: addHours(new Date(), 2) });

    expect(summary.cancelled).toBe(1);
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("cancelled");
    expect(line.cancelReason).toBe("auto_cancel_awaiting_confirmation");

    // The bug this replaces: cancelled + inventory released + money silently kept.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(line.capturedTotal);
    expect(summary.refunded).toBe(line.capturedTotal);
  });

  it("releases the reservation only after the refund is posted", async () => {
    const seeded = await seedPaidLine();
    await runAutoCancel(db, { lane: "fast", now: addHours(new Date(), 2) });

    const holds = await db
      .select()
      .from(reservation)
      .where(eq(reservation.orderLineId, seeded.orderLineId));
    expect(holds.every((h) => h.state === "released")).toBe(true);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBeGreaterThan(0n);
  });

  it("leaves a line alone until its deadline actually passes", async () => {
    await seedPaidLine();
    const summary = await runAutoCancel(db, { lane: "fast", now: new Date() });
    expect(summary.cancelled).toBe(0);
  });

  it("a delay booking is NOT swept by the 1-hour instant rule", async () => {
    const seeded = await seedPaidLine({ bookingType: "delay" });
    // Delay lives in the slow lane and gets 24 hours, so 2 hours in nothing happens.
    await runAutoCancel(db, { lane: "slow", now: addHours(new Date(), 2) });

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("awaitingConfirmation");

    await runAutoCancel(db, { lane: "slow", now: addHours(new Date(), 25) });
    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(after.status).toBe("cancelled");
  });
});

describe("confirm vs auto-cancel: exactly one wins (review A2/A3)", () => {
  it("a confirmed line is NOT cancelled, and nothing of it is released", async () => {
    const seeded = await seedPaidLine();

    // Vendor confirms first; the job then runs with a clock well past the deadline.
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    const summary = await runAutoCancel(db, { lane: "fast", now: addHours(new Date(), 5) });

    expect(summary.cancelled).toBe(0);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("waitingForDelivery");

    // The old blunt cancel released these even when the transition lost.
    const holds = await db
      .select()
      .from(reservation)
      .where(eq(reservation.orderLineId, seeded.orderLineId));
    expect(holds.some((h) => h.state === "confirmed")).toBe(true);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(0n);
  });

  it("racing a confirm against the sweep still leaves exactly one outcome", async () => {
    const seeded = await seedPaidLine();
    const now = addHours(new Date(), 5);

    const [confirmResult] = await Promise.allSettled([
      confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId }),
      runAutoCancel(db, { lane: "fast", now }),
    ]);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    // Whoever won, the line ends in exactly one of the two valid states — never both,
    // never a cancelled line whose money vanished.
    expect(["waitingForDelivery", "cancelled"]).toContain(line.status);

    if (line.status === "cancelled") {
      expect(await renterSpendableBalance(db, seeded.renterId)).toBe(line.capturedTotal);
    } else {
      expect(confirmResult.status).toBe("fulfilled");
      expect(await renterSpendableBalance(db, seeded.renterId)).toBe(0n);
    }
  });
});

describe("settlement: vendor funds + deposit, once (review C2/C4)", () => {
  async function seedReturnedLine(deposit = 200_000n) {
    const seeded = await seedPaidLine({ deposit });
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, {
        orderLineId: seeded.orderLineId,
        from: "outForDelivery",
        to: "renting",
      }),
    );
    const { disputeWindowEndsAt } = await inspectAndFinish(db, {
      orderLineId: seeded.orderLineId,
      vendorUserId: seeded.vendorUserId,
    });
    return { ...seeded, disputeWindowEndsAt };
  }

  it("C1(a): inspectAndFinish stops at `returned` and opens the dispute window", async () => {
    const seeded = await seedReturnedLine();

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("returned");
    expect(line.disputeWindowEndsAt).not.toBeNull();
    expect(line.settledAt).toBeNull();
  });

  it("nothing settles while the dispute window is still open", async () => {
    const seeded = await seedReturnedLine();
    expect(await findSettleableOrderLines(db, new Date())).not.toContain(seeded.orderLineId);

    const result = await settleOrderLine(db, { orderLineId: seeded.orderLineId, now: new Date() });
    expect(result).toEqual({ status: "skipped", reason: "not_due" });
  });

  it("after the window closes it completes the line and releases BOTH halves in one transaction", async () => {
    const seeded = await seedReturnedLine(200_000n);
    const after = addHours(seeded.disputeWindowEndsAt, 1);

    expect(await findSettleableOrderLines(db, after)).toContain(seeded.orderLineId);
    const result = await settleOrderLine(db, { orderLineId: seeded.orderLineId, now: after });

    expect(result.status).toBe("settled");
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("completed");
    expect(line.settledAt).not.toBeNull();

    // Vendor money moved from pending to available; deposit went back to the renter.
    expect(await vendorAvailableBalance(db, seeded.storeId)).toBeGreaterThan(0n);
    expect(await accountBalance(db, "deposit_held", seeded.orderLineId)).toBe(0n);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(200_000n);

    // One ledger transaction, not two — a half-settled order is unrepresentable.
    const settlements = await db
      .select()
      .from(ledgerTransaction)
      .where(eq(ledgerTransaction.orderLineId, seeded.orderLineId));
    expect(settlements.filter((t) => t.kind === "settlement_release")).toHaveLength(1);
  });

  it("running it TWICE moves the money exactly once (review C2)", async () => {
    const seeded = await seedReturnedLine(120_000n);
    const after = addHours(seeded.disputeWindowEndsAt, 1);

    const first = await settleOrderLine(db, { orderLineId: seeded.orderLineId, now: after });
    const balanceAfterFirst = await renterSpendableBalance(db, seeded.renterId);
    const vendorAfterFirst = await vendorAvailableBalance(db, seeded.storeId);

    const second = await settleOrderLine(db, { orderLineId: seeded.orderLineId, now: after });

    expect(first.status).toBe("settled");
    expect(second).toEqual({ status: "skipped", reason: "already_settled" });
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(balanceAfterFirst);
    expect(await vendorAvailableBalance(db, seeded.storeId)).toBe(vendorAfterFirst);
  });

  it("the idempotency key is what actually enforces it, not just the status guard", async () => {
    const seeded = await seedReturnedLine();
    const after = addHours(seeded.disputeWindowEndsAt, 1);
    await settleOrderLine(db, { orderLineId: seeded.orderLineId, now: after });

    const rows = await db
      .select()
      .from(ledgerTransaction)
      .where(eq(ledgerTransaction.idempotencyKey, `vendor_release:${seeded.orderLineId}`));
    expect(rows).toHaveLength(1);
  });
});

describe("overdue late fee: once per Jakarta day (review F1)", () => {
  async function seedRentingOverdue() {
    // Rental already ended, so the line is genuinely overdue.
    const seeded = await seedPaidLine({ period: period(1, 3) });
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await db.transaction((tx) =>
      doTransitionOrderLine(tx, {
        orderLineId: seeded.orderLineId,
        from: "outForDelivery",
        to: "renting",
      }),
    );
    return seeded;
  }

  it("charges once, and a retry the SAME Jakarta day charges nothing more", async () => {
    const seeded = await seedRentingOverdue();
    const day1 = fromJakarta({ year: 2026, month: 1, day: 10, hour: 9 });

    expect(await findOverdueOrderLines(db, day1)).toContain(seeded.orderLineId);

    const first = await chargeLateFee(db, { orderLineId: seeded.orderLineId, now: day1 });
    expect(first.status).toBe("charged");

    // Same local day, a few hours later — an Inngest retry.
    const retry = await chargeLateFee(db, {
      orderLineId: seeded.orderLineId,
      now: fromJakarta({ year: 2026, month: 1, day: 10, hour: 14 }),
    });
    expect(retry).toEqual({ status: "skipped", reason: "already_charged_today" });

    const fees = await db
      .select()
      .from(ledgerTransaction)
      .where(eq(ledgerTransaction.orderLineId, seeded.orderLineId));
    expect(fees.filter((t) => t.kind === "adjustment")).toHaveLength(1);
  });

  it("a DIFFERENT day charges again — the fee is meant to accrue daily", async () => {
    const seeded = await seedRentingOverdue();
    await chargeLateFee(db, {
      orderLineId: seeded.orderLineId,
      now: fromJakarta({ year: 2026, month: 1, day: 10, hour: 9 }),
    });
    const dayTwo = await chargeLateFee(db, {
      orderLineId: seeded.orderLineId,
      now: fromJakarta({ year: 2026, month: 1, day: 11, hour: 9 }),
    });

    expect(dayTwo.status).toBe("charged");
    const fees = await db
      .select()
      .from(ledgerTransaction)
      .where(eq(ledgerTransaction.orderLineId, seeded.orderLineId));
    expect(fees.filter((t) => t.kind === "adjustment")).toHaveLength(2);
  });

  it("the day boundary is JAKARTA's, not UTC's", async () => {
    const seeded = await seedRentingOverdue();
    // 2026-01-10 23:00 UTC is already 2026-01-11 06:00 in Jakarta.
    const lateUtc = new Date("2026-01-10T23:00:00Z");
    const earlyUtcNextDay = new Date("2026-01-11T01:00:00Z"); // still 11 Jan in Jakarta

    expect(lateFeeKey(seeded.orderLineId, lateUtc)).toBe(
      lateFeeKey(seeded.orderLineId, earlyUtcNextDay),
    );

    await chargeLateFee(db, { orderLineId: seeded.orderLineId, now: lateUtc });
    const sameJakartaDay = await chargeLateFee(db, {
      orderLineId: seeded.orderLineId,
      now: earlyUtcNextDay,
    });
    expect(sameJakartaDay).toEqual({ status: "skipped", reason: "already_charged_today" });
  });

  it("pushes the renter's balance negative and opens a debt claim to collect it", async () => {
    const seeded = await seedRentingOverdue();
    await chargeLateFee(db, {
      orderLineId: seeded.orderLineId,
      now: fromJakarta({ year: 2026, month: 1, day: 10, hour: 9 }),
    });

    expect(await renterSpendableBalance(db, seeded.renterId)).toBeLessThan(0n);

    const [claim] = await db
      .select()
      .from(debtClaim)
      .where(eq(debtClaim.userId, seeded.renterId));
    expect(claim.state).toBe("outstanding");
  });
});

describe("courier webhook vs cron: one transition, one history row (review B4)", () => {
  async function seedOutForDelivery() {
    const seeded = await seedPaidLine();
    await confirmOrder(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    await outForDelivery(db, { orderLineId: seeded.orderLineId, vendorUserId: seeded.vendorUserId });
    return seeded;
  }

  it("both triggers fired together produce exactly one transition", async () => {
    const seeded = await seedOutForDelivery();

    const results = await Promise.all([
      startRenting(db, { orderLineId: seeded.orderLineId, trigger: "courier" }),
      startRenting(db, { orderLineId: seeded.orderLineId, trigger: "cron" }),
    ]);

    expect(results.filter((r) => r.transitioned)).toHaveLength(1);

    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("renting");

    const history = await db
      .select()
      .from(orderLineStatusHistory)
      .where(eq(orderLineStatusHistory.orderLineId, seeded.orderLineId));
    expect(history.filter((h) => h.toStatus === "renting")).toHaveLength(1);
  });

  it("the loser reports `transitioned: false` — a success, never an error to retry", async () => {
    const seeded = await seedOutForDelivery();
    await startRenting(db, { orderLineId: seeded.orderLineId, trigger: "courier" });

    // No throw: an Inngest step that threw here would retry forever against a correct row.
    const second = await startRenting(db, { orderLineId: seeded.orderLineId, trigger: "cron" });
    expect(second.transitioned).toBe(false);
  });
});

describe("shipment status may not go backwards (review B3)", () => {
  async function seedShipment() {
    const seeded = await seedPaidLine();
    const provider = new BiteshipProvider({
      apiKey: "biteship_test.fake",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ success: true, id: `bts-${Date.now()}-${Math.random()}`, status: "confirmed" }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    const created = await createShipmentForOrderLine(
      db,
      {
        orderLineId: seeded.orderLineId,
        origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
        destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
        weightKg: 1,
        volumeM3: 0.01,
        itemDescription: "Barang",
        itemValue: 100_000n,
      },
      provider,
    );
    return { ...seeded, ...created };
  }

  it("a late `inTransit` after `delivered` is refused", async () => {
    const seeded = await seedShipment();
    fixtures.trackWebhookEvent(`${seeded.providerReference}:delivered`);
    fixtures.trackWebhookEvent(`${seeded.providerReference}:inTransit`);

    await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference: seeded.providerReference,
      rawStatus: "delivered",
    });

    const outcome = await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference: seeded.providerReference,
      rawStatus: "inTransit",
    });

    expect(outcome).toMatchObject({ status: "updated", changed: false });

    const [row] = await db.select().from(shipment).where(eq(shipment.id, seeded.shipmentId));
    expect(row.status).toBe("delivered");
  });

  it("forward moves still work", async () => {
    const seeded = await seedShipment();
    fixtures.trackWebhookEvent(`${seeded.providerReference}:picked`);
    fixtures.trackWebhookEvent(`${seeded.providerReference}:delivered`);

    await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference: seeded.providerReference,
      rawStatus: "picked",
    });
    const outcome = await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference: seeded.providerReference,
      rawStatus: "delivered",
    });
    expect(outcome).toMatchObject({ changed: true });
  });

  it("the simulator obeys the same guard", async () => {
    const seeded = await seedShipment();
    await simulateShipmentStatus(db, { shipmentId: seeded.shipmentId, toStatus: "delivered" });

    const back = await simulateShipmentStatus(db, {
      shipmentId: seeded.shipmentId,
      toStatus: "picked_up",
    });
    expect(back).toEqual({ changed: false, rejected: "would_regress" });
  });

  it("a shipment reaching `delivered` still does NOT move the order line by itself", async () => {
    const seeded = await seedShipment();
    fixtures.trackWebhookEvent(`${seeded.providerReference}:delivered`);
    await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference: seeded.providerReference,
      rawStatus: "delivered",
    });

    // Fase 7's boundary holds: the job is what promotes the order line, not the webhook.
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("awaitingConfirmation");
  });
});

describe("mock delivery provider still works end to end", () => {
  it("books a shipment against a real order line", async () => {
    const seeded = await seedPaidLine();
    const created = await createShipmentForOrderLine(
      db,
      {
        orderLineId: seeded.orderLineId,
        origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
        destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
        weightKg: 1,
        volumeM3: 0.01,
        itemDescription: "Barang",
        itemValue: 100_000n,
      },
      new MockDeliveryProvider(),
    );
    expect(created.status).toBe("requested");
  });
});

/**
 * Audit U1.3, integration half — the unit half (`createStore` writes 7 rows) is in
 * `modules/catalog/service.test.ts`.
 *
 * `standard` is the DEFAULT booking type and both its auto-cancel rules are
 * `openHoursOnly`. With no `store_hour` rows, `openHoursCutoff` returns `null` and
 * `runAutoCancel` skips the candidate — so before `createStore` seeded hours, an
 * unconfirmed standard order sat in `awaitingConfirmation` forever with the renter's money
 * already captured. This drives the real path: store made by `createStore`, order paid,
 * clock advanced past the 24 open-hour deadline.
 */
describe("auto-cancel reaches `standard` bookings once the store has hours (audit U1.3)", () => {
  async function storeViaService(): Promise<string> {
    const owner = await identityService.signUp(db, {
      name: "Hours Vendor",
      email: `hours-vendor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@renthub.local`,
    });
    fixtures.trackUser(owner.id);
    await db.update(user).set({ isFullyVerified: true }).where(eq(user.id, owner.id));

    const created = await createStore(db, {
      ownerId: owner.id,
      name: "Hours Vendor Store",
      slug: `hours-vendor-store-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(created.id);
    return created.id;
  }

  it("cancels an unconfirmed standard line past its 24 open-hour deadline", async () => {
    const storeId = await storeViaService();
    const seeded = await seedPaidLine({ bookingType: "standard", storeId });

    const [before] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(before.status).toBe("awaitingConfirmation");

    // 48h clears 24 OPEN hours with room to spare under the seeded 00:00–23:59 schedule.
    // Slow lane: the 2-day rental is well past `FAST_LANE_MAX_DURATION_HOURS`.
    const summary = await runAutoCancel(db, { lane: "slow", now: addHours(new Date(), 48) });

    expect(summary.cancelled).toBe(1);
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("cancelled");
    expect(line.cancelReason).toBe("auto_cancel_awaiting_confirmation");
    expect(summary.refunded).toBe(line.capturedTotal);
  });

  it("still respects the deadline — a standard line inside the window is left alone", async () => {
    const storeId = await storeViaService();
    const seeded = await seedPaidLine({ bookingType: "standard", storeId });

    // 2 open-hours in: nowhere near the 24-hour rule. Seeding hours must not turn
    // auto-cancel into "cancel everything the sweep sees".
    const summary = await runAutoCancel(db, { lane: "slow", now: addHours(new Date(), 2) });

    expect(summary.cancelled).toBe(0);
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("awaitingConfirmation");
  });
});
