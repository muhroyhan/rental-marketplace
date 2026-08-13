import { describe, it, expect, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { orderLine } from "@/db/schema/order";
import { debtClaim } from "@/db/schema/payment";
import { ledgerAccount, ledgerEntry, ledgerTransaction } from "@/db/schema/ledger";
import { Fixtures } from "@/db/testing/fixtures";
import { ValidationError } from "@/lib/errors";
import { allocateLargestRemainder } from "@/lib/money";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { postLedgerTransaction, renterSpendableBalance } from "@/modules/ledger/service";
import { assertFundingSane, lineObligations } from "@/modules/order/policy";
import { checkout } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { settleDebtFromBalance } from "./debt";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (d: number) => new Date(Date.UTC(2026, 0, d));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

/** Movement per account kind for one order — the shape the P2.1 probe measured. */
async function accountMovement(orderId: string): Promise<Record<string, bigint>> {
  const rows = await db
    .select({ kind: ledgerAccount.kind, total: sql<string>`SUM(${ledgerEntry.amount})::text` })
    .from(ledgerTransaction)
    .innerJoin(ledgerEntry, eq(ledgerEntry.ledgerTransactionId, ledgerTransaction.id))
    .innerJoin(ledgerAccount, eq(ledgerAccount.id, ledgerEntry.accountId))
    .where(eq(ledgerTransaction.orderId, orderId))
    .groupBy(ledgerAccount.kind);

  return Object.fromEntries(rows.map((r) => [r.kind, BigInt(r.total)]));
}

// ===========================================================================
// allocateLargestRemainder — the last layer of P2.1
// ===========================================================================

describe("allocateLargestRemainder rejects negative weights (P2.1)", () => {
  it("refuses rather than over-allocating past 100%", () => {
    // The exact weights the broken capture produced: total is still positive, so the
    // proportional path used to run and hand the first participant 250/225 = 111%.
    expect(() => allocateLargestRemainder(225_000n, [250_000n, -25_000n])).toThrow(ValidationError);
  });

  it("still handles the all-zero case by degrading to an even split", () => {
    expect(allocateLargestRemainder(100_000n, [0n, 0n, 0n])).toEqual([33_334n, 33_333n, 33_333n]);
  });

  it("normal weights are unaffected", () => {
    expect(allocateLargestRemainder(100_000n, [1n, 1n])).toEqual([50_000n, 50_000n]);
  });
});

describe("assertFundingSane (P2.1)", () => {
  it("passes when the balance leg fits inside the order", () => {
    expect(() =>
      assertFundingSane({ balancePortion: 100_000n, orderFunding: 225_000n, debtAmount: 0n }),
    ).not.toThrow();
  });

  it("refuses a balance leg that exceeds order + debt", () => {
    expect(() =>
      assertFundingSane({ balancePortion: 300_000n, orderFunding: 225_000n, debtAmount: 50_000n }),
    ).toThrow(ValidationError);
  });

  it("refuses a balance leg above the order's own value while a debt is being billed", () => {
    // The exact broken state: balance 250k, order 225k, debt 50k.
    expect(() =>
      assertFundingSane({ balancePortion: 250_000n, orderFunding: 225_000n, debtAmount: 50_000n }),
    ).toThrow(/invariant debt_claim/);
  });
});

// ===========================================================================
// settleDebtFromBalance — the invariant itself
// ===========================================================================

describe("settleDebtFromBalance (P2.1)", () => {
  it("closes the claim once a credit lifts the balance out of debt", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);
    expect(await renterSpendableBalance(db, userId)).toBe(-50_000n);

    await fixtures.creditBalance(userId, 300_000n);
    await db.transaction((tx) => settleDebtFromBalance(tx, userId));

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, userId));
    expect(claim.state).toBe("settled");
    expect(claim.settledAt).not.toBeNull();
    // No ledger movement: the balance was already correct, which is the whole point.
    expect(await renterSpendableBalance(db, userId)).toBe(250_000n);
  });

  it("shrinks the claim to what is still owed on a partial credit", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);
    await fixtures.creditBalance(userId, 20_000n); // still -30.000

    await db.transaction((tx) => settleDebtFromBalance(tx, userId));

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, userId));
    expect(claim.state).toBe("outstanding");
    expect(claim.amount).toBe(30_000n);
    expect(await renterSpendableBalance(db, userId)).toBe(-30_000n);
    // The invariant it exists to keep: an outstanding claim mirrors the shortfall exactly.
    expect(claim.amount).toBe(-(await renterSpendableBalance(db, userId)));
  });

  it("is a no-op when the balance is still fully short, and when there is no claim", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);
    expect(await db.transaction((tx) => settleDebtFromBalance(tx, userId))).toBe(0n);

    const clean = await fixtures.createUser();
    expect(await db.transaction((tx) => settleDebtFromBalance(tx, clean))).toBe(0n);
  });

  it("never RAISES a claim — only `openOrGrowDebtClaim` may do that", async () => {
    const userId = await fixtures.createUser();
    await fixtures.createDebtClaim(userId, 50_000n);

    // Drive the balance further negative WITHOUT growing the claim, so `-spendable` (70.000)
    // now exceeds the claim (50.000). Reconciling must not treat that as licence to raise it.
    await db.transaction(async (tx) => {
      const id = await postLedgerTransaction(tx, {
        kind: "adjustment",
        description: "test: extra debit outside the claim",
        entries: [
          { kind: "renter_balance", scopeId: userId, amount: 20_000n },
          { kind: "platform_cash", scopeId: null, amount: -20_000n },
        ],
      });
      if (id) fixtures.trackLedgerTransaction(id);
    });
    expect(await renterSpendableBalance(db, userId)).toBe(-70_000n);

    await db.transaction((tx) => settleDebtFromBalance(tx, userId));
    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, userId));
    expect(claim.amount).toBe(50_000n);
    expect(claim.state).toBe("outstanding");
  });
});

// ===========================================================================
// The end-to-end scenario the review measured
// ===========================================================================

describe("late fee -> credit -> checkout (P2.1 regression)", () => {
  it("books every rupiah where it belongs", async () => {
    const renterId = await fixtures.createUser();

    // 1. Late fee leaves the renter owing 50.000 — the only production path to a claim.
    await fixtures.createDebtClaim(renterId, 50_000n);
    // 2. A refund / reschedule credit / dispute credit lands afterwards.
    await fixtures.creditBalance(renterId, 300_000n);

    // The invariant must already be restored by the credit path itself; this test seeds the
    // credit directly, so reconcile explicitly to model what those paths now do.
    await db.transaction((tx) => settleDebtFromBalance(tx, renterId));

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("settled");

    // 3. Check out.
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(10, 12),
      destinationAddressId: addressId,
    });

    const balanceBeforeCheckout = await renterSpendableBalance(db, renterId);
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    // The debt is gone, so it is never billed a second time.
    expect(result.debtAmount).toBe(0n);
    expect(result.amountDue).toBe(result.capturedTotal);
    expect(result.balancePortion + result.gatewayPortion).toBe(result.amountDue);

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: `p21-${Date.now()}`,
      paymentIntentId: result.paymentIntentId,
    });
    const balanceAfterCapture = await renterSpendableBalance(db, renterId);

    /**
     * (a) The renter's balance falls by exactly what the balance leg funded — no more, no
     * less. The drop happens at CHECKOUT (`balance_hold` moves it to
     * `renter_balance_reserved`); capture then consumes the reserve without touching
     * spendable again. Before the fix this renter ended 50.000 UP.
     */
    expect(balanceAfterCapture - balanceBeforeCheckout).toBe(-result.balancePortion);

    const movement = await accountMovement(result.orderId);

    // (b) every rupiah the gateway took is recorded as platform cash
    expect(movement.platform_cash ?? 0n).toBe(result.gatewayPortion);

    // (c) the vendor is credited exactly what lineObligations says, not a scaled-up figure
    const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    const expected = lineObligations({
      orderLineId: line.id,
      storeId: line.storeId,
      rentSubtotal: line.rentSubtotal,
      renterFee: line.renterFee,
      vendorFee: line.vendorFee,
      depositTotal: line.depositTotal,
      deliveryFee: line.deliveryFee,
      promoDiscount: line.promoDiscount,
      promoDiscountBornByPlatform: line.promoDiscountBornByPlatform,
    });
    expect(movement.vendor_pending).toBe(expected.vendorPending);
    expect(movement.courier_payable).toBe(expected.courierPayable);
    expect(movement.platform_revenue).toBe(expected.platformRevenue);
  });

  it("a genuinely-in-debt renter still has it billed and settled once", async () => {
    const renterId = await fixtures.createUser();
    await fixtures.createDebtClaim(renterId, 50_000n);

    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(10, 12),
      destinationAddressId: addressId,
    });

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(result.debtAmount).toBe(50_000n);
    // Negative balance contributes nothing, so the gateway funds all of it.
    expect(result.balancePortion).toBe(0n);
    expect(result.gatewayPortion).toBe(result.capturedTotal + 50_000n);

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: `p21b-${Date.now()}`,
      paymentIntentId: result.paymentIntentId,
    });

    // Debt cleared, balance back to zero, cash fully recorded.
    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("settled");
    expect(await renterSpendableBalance(db, renterId)).toBe(0n);

    const movement = await accountMovement(result.orderId);
    expect(movement.platform_cash).toBe(result.gatewayPortion);
  });
});
