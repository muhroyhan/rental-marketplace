import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, cancellationPolicyTier } from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { checkout, doTransitionOrderLine, inspectAndFinish } from "@/modules/order/service";
import { openDispute, listDepositSettlements } from "@/modules/dispute/service";
import { listAuditLogs } from "@/modules/admin/queries";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/**
 * The real `requireRole` is replaced, but its DECISION is not faked away: the mock returns a
 * session only for a user this test made an admin, and throws `UnauthorizedError` otherwise —
 * so `resolveDisputeAction`'s gate is still exercised, just without a Better Auth cookie.
 */
const currentUser = vi.hoisted(() => ({ id: "", role: "user" as "user" | "admin" }));
vi.mock("@/lib/session", async () => {
  const { UnauthorizedError } = await import("@/lib/errors");
  return {
    requireRole: async (role: "admin") => {
      if (!currentUser.id) throw new Error("test did not set a current user");
      if (currentUser.role !== role) throw new UnauthorizedError(`Requires role ${role}`);
      return { user: { id: currentUser.id, role: currentUser.role } };
    },
  };
});

const { previewDisputeSplitAction, resolveDisputeAction } = await import("./actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUser.id = "";
  currentUser.role = "user";
});
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number, hour = 0): Date => new Date(Date.UTC(2026, 0, day, hour));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const DEPOSIT = 500_000n;

let evt = 0;
function nextEventId(): string {
  evt += 1;
  const id = `disputes-action-evt-${Date.now()}-${evt}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function seedOpenDispute() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);

  const itemId = await fixtures.createItem({
    quantity: 1,
    deposit: DEPOSIT,
    weightKg: 1,
    rentalPriceTier: TIER,
  });
  const [pol] = await db
    .select({ cancellationPolicyId: item.cancellationPolicyId })
    .from(item)
    .where(eq(item.id, itemId));
  await db
    .insert(cancellationPolicyTier)
    .values([{ policyId: pol.cancellationPolicyId, minHoursBeforeStart: 0, refundPercent: 100 }]);

  await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(10, 12), destinationAddressId: addressId });
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  const [itemRow] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, line.itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, itemRow.storeId));

  await db.transaction(async (tx) => {
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "awaitingConfirmation", to: "waitingForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "waitingForDelivery", to: "outForDelivery" });
    await doTransitionOrderLine(tx, { orderLineId: line.id, from: "outForDelivery", to: "renting" });
  });
  await inspectAndFinish(db, { orderLineId: line.id, vendorUserId: storeRow.ownerId });

  const opened = await openDispute(db, {
    orderLineId: line.id,
    openedByUserId: storeRow.ownerId,
    reason: "rusak",
  });

  return { renterId, orderId: result.orderId, orderLineId: line.id, disputeId: opened.disputeId };
}

describe("resolveDisputeAction — the admin gate (Q1.1)", () => {
  it("refuses a signed-in non-admin", async () => {
    const seeded = await seedOpenDispute();
    currentUser.id = seeded.renterId;
    currentUser.role = "user";

    const result = await resolveDisputeAction({
      disputeId: seeded.disputeId,
      awardToVendor: "100000",
      awardToRenter: "0",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNAUTHORIZED");
    expect(await listDepositSettlements(db, { orderId: seeded.orderId })).toHaveLength(0);
  });

  it("lets an admin through, and records the audit row", async () => {
    const seeded = await seedOpenDispute();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await resolveDisputeAction({
      disputeId: seeded.disputeId,
      awardToVendor: "150000",
      awardToRenter: "0",
      note: "rusak ringan",
    });

    expect(result.ok).toBe(true);
    const settlements = await listDepositSettlements(db, { orderId: seeded.orderId });
    expect(settlements).toHaveLength(1);
    expect(settlements[0].depositToVendor).toBe(150_000n);

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries[0]).toMatchObject({ action: "dispute.resolve" });
  });

  it("a double submit resolves once and reports a conflict the second time", async () => {
    const seeded = await seedOpenDispute();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const payload = { disputeId: seeded.disputeId, awardToVendor: "100000", awardToRenter: "0" };
    const first = await resolveDisputeAction(payload);
    const second = await resolveDisputeAction(payload);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    // One settlement, not two — the wrapper's guarded state carried the weight.
    expect(await listDepositSettlements(db, { orderId: seeded.orderId })).toHaveLength(1);
  });

  it("two simultaneous submits also settle exactly once", async () => {
    const seeded = await seedOpenDispute();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const payload = { disputeId: seeded.disputeId, awardToVendor: "100000", awardToRenter: "0" };
    const results = await Promise.all([resolveDisputeAction(payload), resolveDisputeAction(payload)]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await listDepositSettlements(db, { orderId: seeded.orderId })).toHaveLength(1);
  });

  it("rejects a non-numeric amount before it reaches the service", async () => {
    const seeded = await seedOpenDispute();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await resolveDisputeAction({
      disputeId: seeded.disputeId,
      awardToVendor: "-5",
      awardToRenter: "0",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("previewDisputeSplitAction (Q1.3)", () => {
  it("returns the live figures without moving anything", async () => {
    const seeded = await seedOpenDispute();
    const adminId = await fixtures.createUser("admin");
    currentUser.id = adminId;
    currentUser.role = "admin";

    const result = await previewDisputeSplitAction({
      disputeId: seeded.disputeId,
      awardToVendor: "999999999",
      awardToRenter: "0",
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.depositHeld).toBe(String(DEPOSIT));
      expect(result.value.depositToVendor).toBe(String(DEPOSIT));
      // The clamp the admin would otherwise never see.
      expect(result.value.unrecoveredVendorClaim).toBe(String(999_999_999n - DEPOSIT));
    }

    // Nothing committed.
    expect(await listDepositSettlements(db, { orderId: seeded.orderId })).toHaveLength(0);
    const [line] = await db.select().from(orderLine).where(eq(orderLine.id, seeded.orderLineId));
    expect(line.status).toBe("disputed");
  });

  it("is admin-only too — a preview leaks live balances", async () => {
    const seeded = await seedOpenDispute();
    currentUser.id = seeded.renterId;
    currentUser.role = "user";

    const result = await previewDisputeSplitAction({
      disputeId: seeded.disputeId,
      awardToVendor: "1",
      awardToRenter: "0",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNAUTHORIZED");
  });
});
