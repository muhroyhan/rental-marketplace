import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine, rescheduleRequest } from "@/db/schema/order";
import { dispute, disputeMessage } from "@/db/schema/dispute";
import { withdrawalRequest } from "@/db/schema/withdrawal";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { getDisputeThreadForParty } from "@/modules/dispute/service";
import { createUserBankInfo } from "@/modules/identity/service";

/**
 * The three Gelombang 3a action modules, exercised the way a browser reaches them.
 *
 * Every test asserts one of two properties, because these are the two a NEW ENTRY POINT can
 * break without the reviewed service underneath noticing:
 *
 *  1. the actor comes from the session, so someone who is not a party is refused; and
 *  2. a double submit produces one effect, because the action calls the wrapper that maps
 *     the DB's partial unique index to a `ConflictError` rather than the `do*` half.
 *
 * The business rules themselves stay tested where they live (`modules/dispute`,
 * `modules/order/reschedule`, `modules/withdrawal`) — duplicating them here would be a
 * second copy to keep in agreement, which is the thing these actions exist to avoid.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUserId = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/session", () => ({
  requireSession: async () => {
    if (!currentUserId.value) throw new Error("test did not set a current user");
    return { user: { id: currentUserId.value } };
  },
}));

const { openDisputeAction, addDisputeMessageAction, withdrawDisputeAction } = await import(
  "./dispute-actions"
);
const { requestRescheduleAction, decideRescheduleAction } = await import("./reschedule-actions");
const { requestWithdrawalAction } = await import("./withdrawal-actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUserId.value = "";
});
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

/**
 * Reschedule targets must be in the FUTURE and far enough out that the line is not instantly
 * past its own §9 dispatch deadline (`assertReschedulePeriod`, G3/F3). Fixed calendar dates
 * would rot the moment the wall clock passed them, so these hang off `now`.
 */
const HOUR_MS = 60 * 60 * 1000;
const FUTURE_START = new Date(Date.now() + 30 * 24 * HOUR_MS);
const TARGET = {
  start: FUTURE_START.toISOString(),
  end: new Date(FUTURE_START.getTime() + 48 * HOUR_MS).toISOString(),
};
/** The rental itself also has to sit in the future, or the line is already overdue. */
const LIVE_PERIOD: Period = {
  start: new Date(Date.now() + 10 * 24 * HOUR_MS),
  end: new Date(Date.now() + 12 * 24 * HOUR_MS),
};

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `party-actions-evt-${Date.now()}-${eventCounter}`;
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

async function seedTiers(itemId: string): Promise<void> {
  const [row] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db
    .insert(cancellationPolicyTier)
    .values([{ policyId: row.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 }]);
}

async function seedPaidLine(options: { deposit?: bigint; rentalPeriod?: Period } = {}) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: 1,
    deposit: options.deposit ?? 500_000n,
    weightKg: 1,
    rentalPriceTier: TIER,
  });
  await seedTiers(itemId);

  await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: options.rentalPeriod ?? period(10, 12),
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
    orderId: result.orderId,
    orderLineId: line.id,
    itemId,
    storeId: line.storeId,
    vendorUserId: await vendorIdOf(itemId),
  };
}

/** A line at `returned`, dispute window open — the only status a claim may be opened from. */
async function seedReturnedLine() {
  const seeded = await seedPaidLine();
  await db.transaction(async (tx) => {
    await doTransitionOrderLine(tx, {
      orderLineId: seeded.orderLineId,
      from: "awaitingConfirmation",
      to: "waitingForDelivery",
    });
    await doTransitionOrderLine(tx, {
      orderLineId: seeded.orderLineId,
      from: "waitingForDelivery",
      to: "outForDelivery",
    });
    await doTransitionOrderLine(tx, {
      orderLineId: seeded.orderLineId,
      from: "outForDelivery",
      to: "renting",
    });
  });
  await inspectAndFinish(db, {
    orderLineId: seeded.orderLineId,
    vendorUserId: seeded.vendorUserId,
  });
  return seeded;
}

// ===========================================================================
// U1.7 — dispute
// ===========================================================================

describe("dispute actions (audit U1.7)", () => {
  it("lets the renter open a claim, and the vendor reply on the same thread", async () => {
    const seeded = await seedReturnedLine();

    currentUserId.value = seeded.renterId;
    const opened = await openDisputeAction({
      orderLineId: seeded.orderLineId,
      orderId: seeded.orderId,
      reason: "Barang datang tergores di bagian lensa",
      claimAmount: "150000",
    });
    expect(opened.ok).toBe(true);

    currentUserId.value = seeded.vendorUserId;
    const replied = await addDisputeMessageAction({
      disputeId: opened.ok ? opened.value.disputeId : "",
      body: "Foto sebelum kirim terlampir",
      orderLineId: seeded.orderLineId,
    });
    expect(replied.ok).toBe(true);

    // Both sides read the same thread, each seeing themselves as the viewer.
    const renterView = await getDisputeThreadForParty(db, {
      orderLineId: seeded.orderLineId,
      userId: seeded.renterId,
    });
    expect(renterView).toMatchObject({ viewerRole: "renter", viewerOpenedIt: true, state: "open" });
    expect(renterView?.messages).toHaveLength(1);
    expect(renterView?.messages[0]?.senderIsViewer).toBe(false);

    const vendorView = await getDisputeThreadForParty(db, {
      orderLineId: seeded.orderLineId,
      userId: seeded.vendorUserId,
    });
    expect(vendorView).toMatchObject({ viewerRole: "vendor", viewerOpenedIt: false });
    expect(vendorView?.messages[0]?.senderIsViewer).toBe(true);
  });

  it("refuses a stranger on every dispute action", async () => {
    const seeded = await seedReturnedLine();
    const stranger = await fixtures.createUser();

    currentUserId.value = seeded.renterId;
    const opened = await openDisputeAction({
      orderLineId: seeded.orderLineId,
      reason: "Barang datang tergores di bagian lensa",
      claimAmount: "0",
    });
    expect(opened.ok).toBe(true);
    const disputeId = opened.ok ? opened.value.disputeId : "";

    currentUserId.value = stranger;
    expect((await addDisputeMessageAction({ disputeId, body: "halo" })).ok).toBe(false);
    expect((await withdrawDisputeAction({ disputeId })).ok).toBe(false);
    expect(
      (
        await openDisputeAction({
          orderLineId: seeded.orderLineId,
          reason: "saya juga mau klaim padahal bukan pihak",
          claimAmount: "0",
        })
      ).ok,
    ).toBe(false);

    // A stranger cannot even READ it — the same `loadLineForParty` test as the write path.
    await expect(
      getDisputeThreadForParty(db, { orderLineId: seeded.orderLineId, userId: stranger }),
    ).rejects.toThrow();

    expect(await db.select().from(disputeMessage).where(eq(disputeMessage.disputeId, disputeId))).toHaveLength(0);
  });

  it("double-submitting `open` produces exactly one dispute", async () => {
    const seeded = await seedReturnedLine();
    currentUserId.value = seeded.renterId;

    const payload = {
      orderLineId: seeded.orderLineId,
      reason: "Barang datang tergores di bagian lensa",
      claimAmount: "0",
    };
    const [first, second] = await Promise.all([
      openDisputeAction(payload),
      openDisputeAction(payload),
    ]);

    // `dispute_one_open_per_line` decides this, not the action — one succeeds, one is a
    // clean ConflictError rather than a second row or a 500.
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    const rows = await db.select().from(dispute).where(eq(dispute.orderLineId, seeded.orderLineId));
    expect(rows).toHaveLength(1);
  });

  it("only the opener may withdraw — the other party is refused", async () => {
    const seeded = await seedReturnedLine();

    currentUserId.value = seeded.renterId;
    const opened = await openDisputeAction({
      orderLineId: seeded.orderLineId,
      reason: "Barang datang tergores di bagian lensa",
      claimAmount: "0",
    });
    const disputeId = opened.ok ? opened.value.disputeId : "";

    currentUserId.value = seeded.vendorUserId;
    expect((await withdrawDisputeAction({ disputeId })).ok).toBe(false);

    currentUserId.value = seeded.renterId;
    expect((await withdrawDisputeAction({ disputeId })).ok).toBe(true);

    const [row] = await db.select().from(dispute).where(eq(dispute.id, disputeId));
    expect(row.state).toBe("withdrawn");
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("returned");
  });
});

// ===========================================================================
// U1.6 — reschedule
// ===========================================================================

describe("reschedule actions (audit U1.6)", () => {
  it("renter requests, vendor decides, and the line's own status never moves", async () => {
    const seeded = await seedPaidLine({ rentalPeriod: LIVE_PERIOD });

    currentUserId.value = seeded.renterId;
    const requested = await requestRescheduleAction({
      orderLineId: seeded.orderLineId,
      orderId: seeded.orderId,
      kind: "reschedule",
      newPeriod: TARGET,
    });
    expect(requested.ok, requested.ok ? "" : requested.error.message).toBe(true);

    // Decision record 0003 §1 — the badge cannot show this, which is why the UI reads the
    // request row as a second source.
    const [duringRequest] = await db
      .select()
      .from(orderLine)
      .where(eq(orderLine.id, seeded.orderLineId));
    expect(duringRequest.status).toBe("awaitingConfirmation");

    currentUserId.value = seeded.vendorUserId;
    const decided = await decideRescheduleAction({
      rescheduleRequestId: requested.ok ? requested.value.rescheduleRequestId : "",
      approve: false,
      orderLineId: seeded.orderLineId,
    });
    expect(decided.ok).toBe(true);
    expect(decided.ok && decided.value.status).toBe("declined");
  });

  it("refuses a request from someone who is not the renter", async () => {
    const seeded = await seedPaidLine({ rentalPeriod: LIVE_PERIOD });
    const stranger = await fixtures.createUser();

    currentUserId.value = stranger;
    const result = await requestRescheduleAction({
      orderLineId: seeded.orderLineId,
      kind: "reschedule",
      newPeriod: TARGET,
    });

    expect(result.ok).toBe(false);
    expect(
      await db.select().from(rescheduleRequest).where(eq(rescheduleRequest.orderLineId, seeded.orderLineId)),
    ).toHaveLength(0);
  });

  it("refuses a decision from a vendor who does not own the line", async () => {
    const seeded = await seedPaidLine({ rentalPeriod: LIVE_PERIOD });
    const otherVendor = await fixtures.createUser();

    currentUserId.value = seeded.renterId;
    const requested = await requestRescheduleAction({
      orderLineId: seeded.orderLineId,
      kind: "reschedule",
      newPeriod: TARGET,
    });

    currentUserId.value = otherVendor;
    const decided = await decideRescheduleAction({
      rescheduleRequestId: requested.ok ? requested.value.rescheduleRequestId : "",
      approve: true,
    });
    expect(decided.ok).toBe(false);

    const [row] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.orderLineId, seeded.orderLineId));
    expect(row.state).toBe("pending");
  });

  it("double-submitting a request produces exactly one active row", async () => {
    const seeded = await seedPaidLine({ rentalPeriod: LIVE_PERIOD });
    currentUserId.value = seeded.renterId;

    const payload = {
      orderLineId: seeded.orderLineId,
      kind: "reschedule" as const,
      newPeriod: TARGET,
    };
    const [first, second] = await Promise.all([
      requestRescheduleAction(payload),
      requestRescheduleAction(payload),
    ]);

    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    const active = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.orderLineId, seeded.orderLineId));
    expect(active.filter((row) => row.state === "pending")).toHaveLength(1);
  });

  it("double-submitting a decision decides once", async () => {
    const seeded = await seedPaidLine({ rentalPeriod: LIVE_PERIOD });

    currentUserId.value = seeded.renterId;
    const requested = await requestRescheduleAction({
      orderLineId: seeded.orderLineId,
      kind: "reschedule",
      newPeriod: TARGET,
    });
    const rescheduleRequestId = requested.ok ? requested.value.rescheduleRequestId : "";

    currentUserId.value = seeded.vendorUserId;
    const results = await Promise.all([
      decideRescheduleAction({ rescheduleRequestId, approve: false }),
      decideRescheduleAction({ rescheduleRequestId, approve: false }),
    ]);

    // The guarded `WHERE state = 'pending'` UPDATE is what makes this one decision.
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const [row] = await db
      .select()
      .from(rescheduleRequest)
      .where(eq(rescheduleRequest.id, rescheduleRequestId));
    expect(row.state).toBe("declined");
  });
});

// ===========================================================================
// U1.8 / U1.16 — withdrawal
// ===========================================================================

describe("withdrawal action (audit U1.8/U1.16)", () => {
  async function seedRenterWithBalance(amount: bigint) {
    const userId = await fixtures.createUser();
    await fixtures.creditBalance(userId, amount);
    const bank = await createUserBankInfo(db, {
      userId,
      bankName: "Bank Satu",
      accountNumber: "1234567890",
      accountHolderName: "Pemilik",
    });
    return { userId, bankInfoId: bank.id };
  }

  it("a renter withdraws their own balance to their own account", async () => {
    const { userId, bankInfoId } = await seedRenterWithBalance(300_000n);
    currentUserId.value = userId;

    const result = await requestWithdrawalAction({
      scope: "renter",
      scopeId: userId,
      amount: "300000",
      bankInfoId,
    });

    expect(result.ok).toBe(true);
    const rows = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.requestedByUserId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].amount).toBe(300_000n);
  });

  it("refuses a renter withdrawing against somebody else's scopeId", async () => {
    const victim = await seedRenterWithBalance(300_000n);
    const attacker = await seedRenterWithBalance(0n);

    currentUserId.value = attacker.userId;
    const result = await requestWithdrawalAction({
      scope: "renter",
      // The payload names the victim; the service compares it against the SESSION user.
      scopeId: victim.userId,
      amount: "300000",
      bankInfoId: attacker.bankInfoId,
    });

    expect(result.ok).toBe(false);
    expect(
      await db.select().from(withdrawalRequest).where(eq(withdrawalRequest.scopeId, victim.userId)),
    ).toHaveLength(0);
  });

  it("refuses a vendor withdrawing from a store they do not own", async () => {
    const seeded = await seedPaidLine();
    const attacker = await seedRenterWithBalance(0n);

    currentUserId.value = attacker.userId;
    const result = await requestWithdrawalAction({
      scope: "vendor",
      scopeId: seeded.storeId,
      amount: "1000",
      bankInfoId: attacker.bankInfoId,
    });

    expect(result.ok).toBe(false);
    expect(
      await db.select().from(withdrawalRequest).where(eq(withdrawalRequest.scopeId, seeded.storeId)),
    ).toHaveLength(0);
  });

  it("double-submitting produces exactly one in-flight request", async () => {
    const { userId, bankInfoId } = await seedRenterWithBalance(300_000n);
    currentUserId.value = userId;

    const payload = {
      scope: "renter" as const,
      scopeId: userId,
      amount: "100000",
      bankInfoId,
    };
    const results = await Promise.all([
      requestWithdrawalAction(payload),
      requestWithdrawalAction(payload),
    ]);

    // `withdrawal_one_in_flight` — the money-leaving path is the one place a second effect
    // could not be undone, so the guard is the database's, not the form's.
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const rows = await db
      .select()
      .from(withdrawalRequest)
      .where(eq(withdrawalRequest.requestedByUserId, userId));
    expect(rows).toHaveLength(1);
  });
});
