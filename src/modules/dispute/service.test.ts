import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { depositSettlement } from "@/db/schema/dispute";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { accountBalance, renterSpendableBalance } from "@/modules/ledger/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import {
  settleOrderLine,
  findSettleableOrderLines,
  vendorAvailableBalance,
  vendorPendingBalance,
} from "@/modules/order/settlement";
import {
  openDispute,
  resolveDispute,
  withdrawDispute,
  addDisputeMessage,
  hasOpenDispute,
  countOpenDisputes,
  listDepositSettlements,
  previewDepositSplit,
  getDepositSettlementForLine,
} from "./service";
import { computeDepositSplit } from "./policy";
import { listAuditLogs } from "@/modules/admin/queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const DEPOSIT = 500_000n;

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `dispute-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function vendorIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

async function seedTiers(itemId: string): Promise<void> {
  const [row] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db.insert(cancellationPolicyTier).values([
    { policyId: row.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 },
  ]);
}

/** A paid, delivered, INSPECTED line sitting at `returned` with its 72h window open. */
async function seedReturnedLine(options: { deposit?: bigint; lines?: number } = {}) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);

  const itemIds: string[] = [];
  const count = options.lines ?? 1;
  for (let i = 0; i < count; i += 1) {
    const itemId = await fixtures.createItem({
      quantity: 1,
      deposit: options.deposit ?? DEPOSIT,
      weightKg: 1,
      rentalPriceTier: TIER,
    });
    await seedTiers(itemId);
    itemIds.push(itemId);
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(10, 12),
      destinationAddressId: addressId,
    });
  }

  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));

  const inspected: { orderLineId: string; itemId: string; vendorUserId: string; storeId: string }[] = [];
  for (const line of lines) {
    const vendorUserId = await vendorIdOf(line.itemId);
    await db.transaction(async (tx) => {
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "awaitingConfirmation", to: "waitingForDelivery" });
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "waitingForDelivery", to: "outForDelivery" });
      await doTransitionOrderLine(tx, { orderLineId: line.id, from: "outForDelivery", to: "renting" });
    });
    await inspectAndFinish(db, { orderLineId: line.id, vendorUserId });
    inspected.push({ orderLineId: line.id, itemId: line.itemId, vendorUserId, storeId: line.storeId });
  }

  return { renterId, orderId: result.orderId, lines: inspected };
}

/** Push a line's dispute window into the past so the settlement job considers it due. */
async function closeWindow(orderLineId: string): Promise<void> {
  await db
    .update(orderLine)
    .set({ disputeWindowEndsAt: new Date(Date.now() - 60 * 60 * 1000) })
    .where(eq(orderLine.id, orderLineId));
}

// ===========================================================================
// Pure split maths (decision 3)
// ===========================================================================

describe("computeDepositSplit (§7.2)", () => {
  const base = {
    depositHeld: 500_000n,
    vendorReleasable: 180_000n,
    awardToVendor: 0n,
    awardToRenter: 0n,
  };

  it("vendor award within the deposit: nothing touches the vendor's own money", () => {
    const split = computeDepositSplit({ ...base, awardToVendor: 200_000n });
    expect(split).toMatchObject({
      depositToVendor: 200_000n,
      depositToRenter: 300_000n,
      vendorDeduction: 0n,
      unrecoveredVendorClaim: 0n,
      vendorReleasedNet: 180_000n,
    });
  });

  it("vendor award ABOVE the deposit stops there — it never becomes a renter credit", () => {
    const split = computeDepositSplit({ ...base, awardToVendor: 900_000n });
    expect(split).toMatchObject({
      depositToVendor: 500_000n,
      depositToRenter: 0n,
      // The whole point of splitting the input: a claim filed AGAINST the renter must not
      // pay the renter. Folding both directions into one number did exactly that.
      vendorDeduction: 0n,
      unrecoveredVendorClaim: 400_000n,
      vendorReleasedNet: 180_000n,
    });
  });

  it("renter award comes out of this line's vendor cut (§7.2's actual sentence)", () => {
    const split = computeDepositSplit({ ...base, awardToRenter: 100_000n });
    expect(split).toMatchObject({
      depositToRenter: 500_000n, // a renter-side claim leaves the deposit alone
      vendorDeduction: 100_000n,
      unrecoveredRenterClaim: 0n,
      vendorReleasedNet: 80_000n,
    });
  });

  it("renter award above the vendor's cut: capped, remainder recorded", () => {
    const split = computeDepositSplit({ ...base, awardToRenter: 500_000n });
    expect(split).toMatchObject({
      vendorDeduction: 180_000n, // all of it, never more
      unrecoveredRenterClaim: 320_000n,
      vendorReleasedNet: 0n, // never negative
    });
  });

  it("zero on both sides returns the whole deposit and the whole vendor cut", () => {
    const split = computeDepositSplit(base);
    expect(split.depositToRenter).toBe(500_000n);
    expect(split.vendorReleasedNet).toBe(180_000n);
  });

  it("invariants hold across the range, in both directions at once", () => {
    const amounts = [0n, 1n, 250_000n, 499_999n, 500_000n, 500_001n, 10_000_000n];
    for (const toVendor of amounts) {
      for (const toRenter of amounts) {
        const split = computeDepositSplit({
          ...base,
          awardToVendor: toVendor,
          awardToRenter: toRenter,
        });
        expect(split.depositToVendor + split.depositToRenter).toBe(base.depositHeld);
        expect(split.vendorReleasedNet).toBeGreaterThanOrEqual(0n);
        expect(split.vendorDeduction).toBeLessThanOrEqual(base.vendorReleasable);
        expect(split.depositToVendor).toBeLessThanOrEqual(base.depositHeld);
      }
    }
  });
});

// ===========================================================================
// E2E — §12 scenario 5
// ===========================================================================

describe("E2E (§12): claim -> freeze -> split -> done", () => {
  it("runs the whole scenario and lands every rupiah where §7.2 says", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];

    const renterBefore = await renterSpendableBalance(db, seeded.renterId);
    const pendingBefore = await vendorPendingBalance(db, line.storeId);
    const availableBefore = await vendorAvailableBalance(db, line.storeId);
    expect(await accountBalance(db, "deposit_held", line.orderLineId)).toBe(-DEPOSIT);

    // --- claim ---
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "Barang kembali dalam keadaan rusak",
      claimAmount: 200_000n,
    });
    expect(opened.role).toBe("vendor");

    const [afterOpen] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));
    expect(afterOpen.status).toBe("disputed");

    // --- freeze: opening moves NO money ---
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(renterBefore);
    expect(await vendorPendingBalance(db, line.storeId)).toBe(pendingBefore);
    expect(await vendorAvailableBalance(db, line.storeId)).toBe(availableBefore);

    await addDisputeMessage(db, {
      disputeId: opened.disputeId,
      senderUserId: seeded.renterId,
      body: "Kerusakan sudah ada sebelum saya sewa",
    });

    // --- freeze holds even once the window has passed ---
    await closeWindow(line.orderLineId);
    const settled = await settleOrderLine(db, { orderLineId: line.orderLineId });
    expect(settled.status).toBe("skipped");
    expect(await vendorAvailableBalance(db, line.storeId)).toBe(availableBefore);

    // --- split ---
    const resolution = await resolveDispute(db, {
      disputeId: opened.disputeId,
      adminId: await fixtures.createUser("admin"),
      awardToVendor: 200_000n,
      note: "Foto kerusakan diterima",
    });
    expect(resolution.depositToVendor).toBe(200_000n);
    expect(resolution.depositToRenter).toBe(300_000n);
    expect(resolution.vendorDeduction).toBe(0n);

    // --- done ---
    const [afterResolve] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));
    expect(afterResolve.status).toBe("completed");
    expect(afterResolve.settledAt).not.toBeNull();

    // Deposit fully discharged, nothing left held.
    expect(await accountBalance(db, "deposit_held", line.orderLineId)).toBe(0n);
    // Renter got their share of the deposit back.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(renterBefore + 300_000n);
    // Vendor got the award plus their normal cut, and pending is emptied.
    expect(await vendorAvailableBalance(db, line.storeId)).toBe(
      availableBefore + 200_000n + pendingBefore,
    );
    expect(await vendorPendingBalance(db, line.storeId)).toBe(0n);

    const [record] = await db
      .select()
      .from(depositSettlement)
      .where(eq(depositSettlement.disputeId, opened.disputeId));
    expect(record.depositToVendor).toBe(200_000n);
    expect(record.unrecoveredVendorClaim).toBe(0n);
    expect(record.unrecoveredRenterClaim).toBe(0n);
  });
});

// ===========================================================================
// Race + guards
// ===========================================================================

describe("dispute vs auto-settlement", () => {
  it("a dispute opened concurrently with the job: funds never escape", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    await closeWindow(line.orderLineId);

    const availableBefore = await vendorAvailableBalance(db, line.storeId);

    const [openResult, settleResult] = await Promise.allSettled([
      openDispute(db, {
        orderLineId: line.orderLineId,
        openedByUserId: line.vendorUserId,
        reason: "rusak",
      }),
      settleOrderLine(db, { orderLineId: line.orderLineId }),
    ]);

    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));

    if (openResult.status === "fulfilled") {
      // The dispute won: the line is frozen and nothing was released.
      expect(after.status).toBe("disputed");
      expect(after.settledAt).toBeNull();
      expect(await vendorAvailableBalance(db, line.storeId)).toBe(availableBefore);
      if (settleResult.status === "fulfilled") {
        expect(settleResult.value.status).toBe("skipped");
      }
    } else {
      // Settlement won: the line completed and the dispute was refused outright.
      expect(after.status).toBe("completed");
      expect(after.settledAt).not.toBeNull();
      expect(await hasOpenDispute(db, line.orderLineId)).toBe(false);
    }

    // What must never happen: money released AND a live claim against it.
    const released = (await vendorAvailableBalance(db, line.storeId)) > availableBefore;
    expect(released && (await hasOpenDispute(db, line.orderLineId))).toBe(false);
  });

  it("only one dispute may be open per line", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];

    await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await expect(
      openDispute(db, {
        orderLineId: line.orderLineId,
        openedByUserId: seeded.renterId,
        reason: "tidak sesuai",
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("resolving twice moves money once (guarded state + idempotency key)", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 100_000n });
    const availableAfterFirst = await vendorAvailableBalance(db, line.storeId);
    const renterAfterFirst = await renterSpendableBalance(db, seeded.renterId);

    await expect(
      resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 100_000n }),
    ).rejects.toThrow(ConflictError);

    expect(await vendorAvailableBalance(db, line.storeId)).toBe(availableAfterFirst);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(renterAfterFirst);
  });

  it("a dispute cannot be opened outside the 72h window, or from a non-returned status", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    await closeWindow(line.orderLineId);

    await expect(
      openDispute(db, {
        orderLineId: line.orderLineId,
        openedByUserId: seeded.renterId,
        reason: "telat",
      }),
    ).rejects.toThrow(/jendela dispute/i);

    // Settle it, then try again — now the status guard is what refuses.
    await settleOrderLine(db, { orderLineId: line.orderLineId });
    await expect(
      openDispute(db, {
        orderLineId: line.orderLineId,
        openedByUserId: seeded.renterId,
        reason: "telat",
      }),
    ).rejects.toThrow(/returned/);
  });

  it("a stranger can neither open nor comment", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const stranger = await fixtures.createUser();

    await expect(
      openDispute(db, { orderLineId: line.orderLineId, openedByUserId: stranger, reason: "x" }),
    ).rejects.toThrow(UnauthorizedError);

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "rusak",
    });
    await expect(
      addDisputeMessage(db, { disputeId: opened.disputeId, senderUserId: stranger, body: "hi" }),
    ).rejects.toThrow(UnauthorizedError);
  });
});

describe("overclaim (decision 3)", () => {
  it("a claim beyond deposit + vendor cut never drives vendor_pending negative", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");
    const renterBefore = await renterSpendableBalance(db, seeded.renterId);

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "hilang total",
      claimAmount: 50_000_000n,
    });

    const resolution = await resolveDispute(db, {
      disputeId: opened.disputeId,
      adminId,
      awardToVendor: 50_000_000n,
    });

    expect(resolution.unrecoveredVendorClaim).toBeGreaterThan(0n);
    // Funded by the deposit and nothing else: the renter is never CREDITED for a claim
    // filed against them, which is what a single-input split silently did.
    expect(resolution.vendorDeduction).toBe(0n);
    expect(resolution.depositToVendor).toBe(DEPOSIT);
    expect(resolution.depositToRenter).toBe(0n);

    // Neither account went negative.
    expect(await vendorPendingBalance(db, line.storeId)).toBe(0n);
    expect(await vendorAvailableBalance(db, line.storeId)).toBeGreaterThanOrEqual(0n);
    // The renter lost their deposit and gained nothing.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(renterBefore);

    const [record] = await db
      .select()
      .from(depositSettlement)
      .where(eq(depositSettlement.disputeId, opened.disputeId));
    expect(record.unrecoveredVendorClaim).toBe(resolution.unrecoveredVendorClaim);
  });
});

describe("partial freeze (decision 1)", () => {
  it("one disputed line does not delay its undisputed sibling", async () => {
    const seeded = await seedReturnedLine({ lines: 2 });
    const [lineA, lineB] = seeded.lines;

    await openDispute(db, {
      orderLineId: lineA.orderLineId,
      openedByUserId: lineA.vendorUserId,
      reason: "rusak",
    });

    await closeWindow(lineA.orderLineId);
    await closeWindow(lineB.orderLineId);

    // The job's own selection must not even see the disputed line.
    const due = await findSettleableOrderLines(db, new Date());
    expect(due).toContain(lineB.orderLineId);
    expect(due).not.toContain(lineA.orderLineId);

    const settled = await settleOrderLine(db, { orderLineId: lineB.orderLineId });
    expect(settled.status).toBe("settled");

    const [a] = await db.select().from(orderLine).where(eq(orderLine.id, lineA.orderLineId));
    const [b] = await db.select().from(orderLine).where(eq(orderLine.id, lineB.orderLineId));
    expect(a.status).toBe("disputed");
    expect(b.status).toBe("completed");

    // B's deposit came back; A's is still held.
    expect(await accountBalance(db, "deposit_held", lineB.orderLineId)).toBe(0n);
    expect(await accountBalance(db, "deposit_held", lineA.orderLineId)).toBe(-DEPOSIT);
  });
});

describe("withdrawn dispute", () => {
  it("hands the line back to normal settlement with nothing deducted", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "salah paham",
    });
    await withdrawDispute(db, { disputeId: opened.disputeId, userId: seeded.renterId });

    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));
    expect(after.status).toBe("returned");
    expect(await hasOpenDispute(db, line.orderLineId)).toBe(false);

    await closeWindow(line.orderLineId);
    const settled = await settleOrderLine(db, { orderLineId: line.orderLineId });
    expect(settled.status).toBe("settled");
    // Full deposit back — a withdrawn claim deducts nothing.
    expect(await accountBalance(db, "deposit_held", line.orderLineId)).toBe(0n);
  });

  it("only the opener may withdraw", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "x",
    });

    await expect(
      withdrawDispute(db, { disputeId: opened.disputeId, userId: line.vendorUserId }),
    ).rejects.toThrow(UnauthorizedError);
  });
});

describe("the settlement bug this fase closes", () => {
  it("a resolved line is never re-released by the settlement job", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: seeded.renterId,
      reason: "barang tidak sesuai deskripsi",
      claimAmount: 100_000n,
    });
    // A RENTER award, which is the only thing that actually deducts from the vendor's cut —
    // and therefore the only case settlement could hand straight back.
    const resolution = await resolveDispute(db, {
      disputeId: opened.disputeId,
      adminId,
      awardToRenter: 100_000n,
    });
    expect(resolution.vendorDeduction).toBeGreaterThan(0n);

    const availableAfterResolve = await vendorAvailableBalance(db, line.storeId);
    const pendingAfterResolve = await vendorPendingBalance(db, line.storeId);

    // The job must not touch it. Before this fase, routing back through `returned` would
    // have released the FROZEN snapshot figure and handed the deduction straight back.
    await closeWindow(line.orderLineId);
    const again = await settleOrderLine(db, { orderLineId: line.orderLineId });
    expect(again.status).toBe("skipped");

    expect(await vendorAvailableBalance(db, line.storeId)).toBe(availableAfterResolve);
    expect(await vendorPendingBalance(db, line.storeId)).toBe(pendingAfterResolve);
    expect(await findSettleableOrderLines(db, new Date())).not.toContain(line.orderLineId);
  });
});

describe("admin reads (sisa Fase 13): countOpenDisputes / listDepositSettlements", () => {
  it("countOpenDisputes reflects open/resolved/withdrawn transitions", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const before = await countOpenDisputes(db);

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });
    expect(await countOpenDisputes(db)).toBe(before + 1);

    await withdrawDispute(db, { disputeId: opened.disputeId, userId: line.vendorUserId });
    expect(await countOpenDisputes(db)).toBe(before);
  });

  it("listDepositSettlements returns a resolved dispute's record, filterable by orderId", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");

    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });
    await resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 100_000n });

    const all = await listDepositSettlements(db, { orderId: seeded.orderId });
    expect(all).toHaveLength(1);
    expect(all[0].orderLineId).toBe(line.orderLineId);
    expect(all[0].depositToVendor).toBe(100_000n);

    const otherOrder = await listDepositSettlements(db, { orderId: "does-not-exist" });
    expect(otherOrder).toHaveLength(0);
  });
});

// ===========================================================================
// Q1.1 — only an admin may decide a dispute
// ===========================================================================

describe("resolveDispute — actor must be an admin (Q1.1)", () => {
  it("refuses the RENTER of the disputed line", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    // Before the fix this succeeded: the renter awarded themselves the deposit back and was
    // recorded as the deciding admin.
    await expect(
      resolveDispute(db, {
        disputeId: opened.disputeId,
        adminId: seeded.renterId,
        awardToVendor: 100_000n,
      }),
    ).rejects.toThrow(UnauthorizedError);

    const [stillOpen] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));
    expect(stillOpen.status).toBe("disputed");
    expect(await listDepositSettlements(db, { orderId: seeded.orderId })).toHaveLength(0);
  });

  it("refuses the VENDOR of the disputed line", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await expect(
      resolveDispute(db, {
        disputeId: opened.disputeId,
        adminId: line.vendorUserId,
        awardToVendor: 100_000n,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });

  it("refuses an id that is not a user at all", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await expect(
      resolveDispute(db, {
        disputeId: opened.disputeId,
        adminId: "ghost-user-does-not-exist",
        awardToVendor: 100_000n,
      }),
    ).rejects.toThrow(NotFoundError);
  });

  it("a plain signed-in user who is party to nothing is still refused", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const bystander = await fixtures.createUser();
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await expect(
      resolveDispute(db, { disputeId: opened.disputeId, adminId: bystander, awardToVendor: 1n }),
    ).rejects.toThrow(UnauthorizedError);
  });
});

// ===========================================================================
// Q1.3 — the preview must equal what the commit actually does
// ===========================================================================

describe("previewDepositSplit (Q1.3)", () => {
  it("reports the real depositHeld and vendorReleasable, and matches the committed split", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    const preview = await previewDepositSplit(db, {
      disputeId: opened.disputeId,
      awardToVendor: 200_000n,
    });
    expect(preview.depositHeld).toBe(DEPOSIT);
    expect(preview.vendorReleasable).toBeGreaterThan(0n);

    const committed = await resolveDispute(db, {
      disputeId: opened.disputeId,
      adminId,
      awardToVendor: 200_000n,
    });

    // The whole point: what the admin was shown is what happened.
    expect(committed.depositToVendor).toBe(preview.depositToVendor);
    expect(committed.depositToRenter).toBe(preview.depositToRenter);
    expect(committed.vendorDeduction).toBe(preview.vendorDeduction);
    expect(committed.unrecoveredVendorClaim).toBe(preview.unrecoveredVendorClaim);
    expect(committed.unrecoveredRenterClaim).toBe(preview.unrecoveredRenterClaim);
  });

  it("surfaces the clamp on an over-claim instead of hiding it", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "hilang total",
    });

    const preview = await previewDepositSplit(db, {
      disputeId: opened.disputeId,
      awardToVendor: 999_999_999n,
    });

    // The admin can see, before committing, that most of the award cannot be funded.
    expect(preview.depositToVendor).toBe(DEPOSIT);
    expect(preview.unrecoveredVendorClaim).toBe(999_999_999n - DEPOSIT);
  });

  it("moves no money — it is a read", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });
    const before = await renterSpendableBalance(db, seeded.renterId);

    await previewDepositSplit(db, { disputeId: opened.disputeId, awardToVendor: 200_000n });

    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(before);
    const [stillDisputed] = await db.select().from(orderLine).where(eq(orderLine.id, line.orderLineId));
    expect(stillDisputed.status).toBe("disputed");
  });
});

// ===========================================================================
// Q1.4 — a resolution is an admin action and must appear in the audit log
// ===========================================================================

describe("resolveDispute — audit trail (Q1.4)", () => {
  it("records dispute.resolve in the same transaction as the money", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 150_000n, note: "foto rusak" });

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "dispute.resolve",
      targetType: "dispute",
      targetId: opened.disputeId,
    });
    expect(entries[0].metadata).toMatchObject({
      orderLineId: line.orderLineId,
      awardToVendor: "150000",
      depositToVendor: "150000",
      note: "foto rusak",
    });
  });

  it("a refused resolution leaves no audit row behind", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });

    await expect(
      resolveDispute(db, { disputeId: opened.disputeId, adminId: seeded.renterId, awardToVendor: 1n }),
    ).rejects.toThrow(UnauthorizedError);

    const { entries } = await listAuditLogs(db, { actorId: seeded.renterId });
    expect(entries).toHaveLength(0);
  });
});

/**
 * Audit U1.13 — `deposit_settlement` had a reader (`listDepositSettlements`) but only
 * `/admin/deposits` ever called it. The renter and vendor a resolution actually happened to
 * had no way to see the committed split.
 */
describe("getDepositSettlementForLine (audit U1.13)", () => {
  it("returns null for a line with no dispute at all", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];

    expect(
      await getDepositSettlementForLine(db, { orderLineId: line.orderLineId, userId: seeded.renterId }),
    ).toBeNull();
  });

  it("returns null while a dispute is still open — nothing has been committed yet", async () => {
    const seeded = await seedReturnedLine();
    const line = seeded.lines[0];
    await openDispute(db, { orderLineId: line.orderLineId, openedByUserId: line.vendorUserId, reason: "rusak" });

    expect(
      await getDepositSettlementForLine(db, { orderLineId: line.orderLineId, userId: seeded.renterId }),
    ).toBeNull();
  });

  it("both the renter and the vendor see the SAME committed split after resolution", async () => {
    const seeded = await seedReturnedLine({ deposit: 500_000n });
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "lensa retak",
    });
    await resolveDispute(db, {
      disputeId: opened.disputeId,
      adminId,
      awardToVendor: 150_000n,
      note: "foto sebelum/sesudah dicocokkan",
    });

    const forRenter = await getDepositSettlementForLine(db, {
      orderLineId: line.orderLineId,
      userId: seeded.renterId,
    });
    const forVendor = await getDepositSettlementForLine(db, {
      orderLineId: line.orderLineId,
      userId: line.vendorUserId,
    });

    expect(forRenter).not.toBeNull();
    expect(forRenter).toEqual(forVendor); // one committed row, read identically by both sides
    expect(forRenter).toMatchObject({
      depositToVendor: 150_000n,
      depositToRenter: 350_000n,
      note: "foto sebelum/sesudah dicocokkan",
    });
  });

  it("refuses a stranger to the line", async () => {
    const seeded = await seedReturnedLine({ deposit: 500_000n });
    const line = seeded.lines[0];
    const adminId = await fixtures.createUser("admin");
    const stranger = await fixtures.createUser();
    const opened = await openDispute(db, {
      orderLineId: line.orderLineId,
      openedByUserId: line.vendorUserId,
      reason: "rusak",
    });
    await resolveDispute(db, { disputeId: opened.disputeId, adminId, awardToVendor: 100_000n });

    await expect(
      getDepositSettlementForLine(db, { orderLineId: line.orderLineId, userId: stranger }),
    ).rejects.toThrow(UnauthorizedError);
  });
});
