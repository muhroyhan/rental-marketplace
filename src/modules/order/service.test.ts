import { describe, it, expect, afterEach } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { order, orderLine } from "@/db/schema/order";
import { paymentIntent, debtClaim } from "@/db/schema/payment";
import { promoCode, promoCodeUsage } from "@/db/schema/promo";
import { reservation } from "@/db/schema/availability";
import { cart, cartLine } from "@/db/schema/cart";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine, applyPromoToCart } from "@/modules/cart/service";
import {
  countLedgerTransactionsForOrder,
  renterReservedBalance,
  renterSpendableBalance,
} from "@/modules/ledger/service";
import { checkout, cancelOrder } from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

/** A renter with a cart holding one line, ready to check out. */
async function seedCheckout(options: { quantity?: number; deposit?: bigint } = {}) {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: options.quantity ?? 1,
    deposit: options.deposit ?? 0n,
    weightKg: 1,
    rentalPriceTier: TIER,
  });
  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(1, 3),
    destinationAddressId: addressId,
  });
  return { renterId, cartId, itemId, addressId };
}

describe("checkout — one atomic transaction (review A1)", () => {
  it("creates the order, holds inventory, and opens a pending payment intent", async () => {
    const { renterId, cartId, itemId } = await seedCheckout();

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    const [orderRow] = await db.select().from(order).where(eq(order.id, result.orderId));
    expect(orderRow.capturedTotal).toBeGreaterThan(0n);

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    expect(lines).toHaveLength(1);
    expect(lines[0].status).toBe("awaitingPayment");

    const holds = await db
      .select()
      .from(reservation)
      .where(and(eq(reservation.itemId, itemId), eq(reservation.state, "hold")));
    expect(holds).toHaveLength(1);
    expect(holds[0].orderLineId).toBe(lines[0].id);

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.orderId, result.orderId));
    expect(intent.state).toBe("pending");
    expect(intent.amount).toBe(result.amountDue);
  });

  it("D2: the hold and the payment intent share ONE deadline instant", async () => {
    const { renterId, cartId, itemId } = await seedCheckout();
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.orderId, result.orderId));
    const [hold] = await db
      .select()
      .from(reservation)
      .where(eq(reservation.itemId, itemId));

    expect(hold.expiresAt?.getTime()).toBe(intent.expiresAt.getTime());
  });

  it("B1: an order awaiting payment has ZERO ledger rows", async () => {
    const { renterId, cartId } = await seedCheckout();
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(await countLedgerTransactionsForOrder(db, result.orderId)).toBe(0);
  });

  it("A4: two tabs, one cart -> exactly ONE order", async () => {
    // quantity 2 so the exclusion constraint does not decide this for us: without the
    // cart guard both checkouts would legitimately find a free slot.
    const { renterId, cartId } = await seedCheckout({ quantity: 2 });

    const results = await Promise.allSettled([
      checkout(db, { cartId, renterId }),
      checkout(db, { cartId, renterId }),
    ]);

    const ok = results.filter((r) => r.status === "fulfilled");
    expect(ok).toHaveLength(1);
    for (const settled of ok) {
      fixtures.trackOrder((settled as PromiseFulfilledResult<{ orderId: string }>).value.orderId);
    }

    const orders = await db.select().from(order).where(eq(order.renterId, renterId));
    expect(orders).toHaveLength(1);

    const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.status).toBe("converted");
  });

  it("A2: availability lost at the last second leaves NO promo usage and NO attached debt", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });

    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent" });
    await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    await fixtures.createDebtClaim(renterId, 50_000n);

    // Someone else takes the only slot before this checkout runs.
    const rivalRenter = await fixtures.createUser();
    const rivalCart = await fixtures.createCart(rivalRenter);
    const rivalAddress = await fixtures.createUserAddress(rivalRenter);
    await addCartLine(db, { userId: rivalRenter,
      cartId: rivalCart,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: rivalAddress,
    });
    const rival = await checkout(db, { cartId: rivalCart, renterId: rivalRenter });
    fixtures.trackOrder(rival.orderId);

    await expect(checkout(db, { cartId, renterId })).rejects.toThrow(ConflictError);

    // Everything the failed attempt touched must have rolled back with the transaction.
    const usages = await db
      .select()
      .from(promoCodeUsage)
      .where(and(eq(promoCodeUsage.promoCodeId, promoCodeId), eq(promoCodeUsage.userId, renterId)));
    expect(usages).toHaveLength(0);

    const claims = await db
      .select()
      .from(debtClaim)
      .where(eq(debtClaim.userId, renterId));
    expect(claims).toHaveLength(1);
    expect(claims[0].state).toBe("outstanding");
    expect(claims[0].attachedOrderId).toBeNull();
  });

  it("A3: two checkouts contending on the SAME promo and item do not deadlock", async () => {
    const promoCodeId = await fixtures.createPromoCode({ value: 5n, type: "percent", quota: 5 });
    const sharedItem = await fixtures.createItem({
      quantity: 2,
      weightKg: 1,
      rentalPriceTier: TIER,
    });

    const buildCart = async () => {
      const renterId = await fixtures.createUser();
      const cartId = await fixtures.createCart(renterId);
      const addressId = await fixtures.createUserAddress(renterId);
      await addCartLine(db, { userId: renterId,
        cartId,
        itemId: sharedItem,
        qty: 1,
        period: period(1, 3),
        destinationAddressId: addressId,
      });
      await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
      return { renterId, cartId };
    };

    const a = await buildCart();
    const b = await buildCart();

    const results = await Promise.allSettled([
      checkout(db, { cartId: a.cartId, renterId: a.renterId }),
      checkout(db, { cartId: b.cartId, renterId: b.renterId }),
    ]);

    for (const settled of results) {
      if (settled.status === "rejected") {
        // A genuine availability/promo conflict is fine; an unhandled deadlock is not.
        expect(settled.reason).toBeInstanceOf(ConflictError);
      } else {
        fixtures.trackOrder(settled.value.orderId);
      }
    }
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
  });

  /**
   * E2E-suite finding (Task 7 follow-up): `addCartLine` took no lock at all, so nothing
   * stopped it landing between `checkout`'s read of the cart's lines and its `UPDATE ... SET
   * status = 'converted'` — the new line joined neither the order just placed nor any future
   * one, silently consuming real stock for nothing. Reproduced directly under the E2E suite's
   * heavy concurrency (many tests sharing one persona's one real cart): a foreign item ending
   * up referenced by another test's order, later failing THAT test's fixture cleanup with an
   * FK violation, and a DIFFERENT test's own later checkout finding its stock already gone.
   * Both `addCartLine` and `checkout` now take the same per-renter advisory lock as their
   * first statement, so this race can only resolve one of two ways — both asserted below.
   */
  it("A6: addCartLine racing checkout on the same cart never silently orphans a line", async () => {
    const { renterId, cartId, itemId, addressId } = await seedCheckout({ quantity: 3 });

    const [checkoutResult, addResult] = await Promise.allSettled([
      checkout(db, { cartId, renterId }),
      addCartLine(db, {
        userId: renterId,
        cartId,
        itemId,
        qty: 1,
        period: period(1, 3),
        destinationAddressId: addressId,
      }),
    ]);

    expect(checkoutResult.status).toBe("fulfilled");
    const orderId = (checkoutResult as PromiseFulfilledResult<{ orderId: string }>).value.orderId;
    fixtures.trackOrder(orderId);
    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, orderId));

    if (addResult.status === "fulfilled") {
      // Won the lock first, before checkout converted the cart — its line must be IN the order.
      expect(lines).toHaveLength(2);
    } else {
      // Lost the race to an already-converted cart — must fail loudly, never insert unseen.
      expect(addResult.reason).toBeInstanceOf(ConflictError);
      expect(lines).toHaveLength(1);
      const remaining = await db.select().from(cartLine).where(eq(cartLine.cartId, cartId));
      expect(remaining).toHaveLength(1);
    }
  });
});

describe("checkout — debt claim (review E1)", () => {
  it("attaches an outstanding debt and adds it to the amount due", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.createDebtClaim(renterId, 50_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(result.debtAmount).toBe(50_000n);
    expect(result.amountDue).toBe(result.capturedTotal + 50_000n);

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("attached");
    expect(claim.attachedOrderId).toBe(result.orderId);
  });

  it("two tabs, one debt -> billed exactly ONCE", async () => {
    const renterId = await fixtures.createUser();
    const addressId = await fixtures.createUserAddress(renterId);
    await fixtures.createDebtClaim(renterId, 50_000n);

    // Two independent carts for the same renter, checked out concurrently.
    const carts: string[] = [];
    for (let i = 0; i < 2; i++) {
      const cartId = await fixtures.createCart(renterId);
      const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
      await addCartLine(db, { userId: renterId,
        cartId,
        itemId,
        qty: 1,
        period: period(1, 3),
        destinationAddressId: addressId,
      });
      carts.push(cartId);
    }

    const results = await Promise.allSettled(
      carts.map((cartId) => checkout(db, { cartId, renterId })),
    );

    const succeeded = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof checkout>>> =>
        r.status === "fulfilled",
    );
    for (const settled of succeeded) fixtures.trackOrder(settled.value.orderId);

    expect(succeeded).toHaveLength(2);
    const withDebt = succeeded.filter((r) => r.value.debtAmount > 0n);
    expect(withDebt).toHaveLength(1);

    const claims = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claims).toHaveLength(1);
    expect(claims[0].state).toBe("attached");
  });

  it("a cancelled checkout returns the debt to outstanding so it is not lost (review E2)", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.createDebtClaim(renterId, 50_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("outstanding");
    expect(claim.attachedOrderId).toBeNull();
  });
});

describe("checkout — split payment holds balance, never debits it (review C1)", () => {
  it("moves balance to reserved and leaves the gateway portion outstanding", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.creditBalance(renterId, 80_000n);

    expect(await renterSpendableBalance(db, renterId)).toBe(80_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(result.balancePortion).toBe(80_000n);
    expect(result.gatewayPortion).toBe(result.amountDue - 80_000n);

    // Held, not spent: spendable drops to zero but the money is still the renter's.
    expect(await renterSpendableBalance(db, renterId)).toBe(0n);
    expect(await renterReservedBalance(db, renterId)).toBe(80_000n);
  });

  it("cancelling gives the held balance straight back", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.creditBalance(renterId, 80_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });

    expect(await renterSpendableBalance(db, renterId)).toBe(80_000n);
    expect(await renterReservedBalance(db, renterId)).toBe(0n);
  });

  it("a balance bigger than the order funds it entirely, no gateway leg", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.creditBalance(renterId, 10_000_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(result.gatewayPortion).toBe(0n);
    expect(result.balancePortion).toBe(result.amountDue);
  });
});

describe("checkout — compensation is centralised and idempotent (review E2)", () => {
  it("cancel releases reservations, voids the promo usage and frees the debt in one go", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });
    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent" });
    await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    await fixtures.createDebtClaim(renterId, 25_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });

    const holds = await db
      .select()
      .from(reservation)
      .where(and(eq(reservation.itemId, itemId), inArray(reservation.state, ["hold", "confirmed"])));
    expect(holds).toHaveLength(0);

    const [usage] = await db
      .select()
      .from(promoCodeUsage)
      .where(eq(promoCodeUsage.promoCodeId, promoCodeId));
    expect(usage.state).toBe("voided");

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("outstanding");

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    expect(lines[0].status).toBe("cancelled");
    expect(lines[0].cancelReason).toBe("payment_expired");
  });

  it("cancelling twice is a no-op, not a double release", async () => {
    const { renterId, cartId } = await seedCheckout();
    await fixtures.creditBalance(renterId, 50_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });
    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });

    // The balance came back exactly once.
    expect(await renterSpendableBalance(db, renterId)).toBe(50_000n);
    expect(await renterReservedBalance(db, renterId)).toBe(0n);
  });

  it("the freed slot is immediately bookable again", async () => {
    const { renterId, cartId, itemId, addressId } = await seedCheckout();
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    await cancelOrder(db, { orderId: result.orderId, reason: "payment_expired" });

    const secondCart = await fixtures.createCart(renterId);
    await addCartLine(db, { userId: renterId,
      cartId: secondCart,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });
    const second = await checkout(db, { cartId: secondCart, renterId });
    fixtures.trackOrder(second.orderId);
    expect(second.orderId).toBeTruthy();
  });
});

/**
 * Regression for the `allocateLargestRemainder` all-zero-weights path.
 *
 * `checkout` spreads the cart-level promo discount across lines weighted by `rentSubtotal`.
 * A zero-priced item makes every weight zero, and a `scope: 'delivery'` promo still yields a
 * non-zero discount there (`promo/policy.eligibleBase` reads delivery fees for that scope).
 * The primitive used to return zeros for that input, dropping the discount from every line
 * snapshot while `order.promo_discount` kept the real figure — so `capturedTotal` never
 * subtracted it and the renter paid full price for a granted discount.
 */
describe("checkout — promo split when every line prices at zero", () => {
  it("keeps order.promoDiscount equal to the sum of its lines' frozen shares", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);

    // price_per_unit = 0 is accepted by both the schema and `addRentalPriceTier`.
    const itemId = await fixtures.createItem({
      quantity: 1,
      weightKg: 1,
      rentalPriceTier: { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 0n },
    });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });

    // `scope: 'delivery'` — its eligible base is the delivery fee, so the discount is
    // non-zero even though every line's rentSubtotal is 0.
    const [promo] = await db
      .insert(promoCode)
      .values({
        code: `ZEROPRICE-${Date.now()}`,
        type: "fixed",
        scope: "delivery",
        status: "active",
        value: 5_000n,
        minTransaction: 0n,
        platformBornePercent: 100,
        startsAt: new Date(Date.now() - 86_400_000),
        endsAt: new Date(Date.now() + 86_400_000),
      })
      .returning({ id: promoCode.id });
    fixtures.trackPromoCode(promo.id);

    const applied = await applyPromoToCart(db, { cartId, promoCodeId: promo.id, userId: renterId });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.discount).toBeGreaterThan(0n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    const [orderRow] = await db.select().from(order).where(eq(order.id, result.orderId));
    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));

    const lineDiscountTotal = lines.reduce((sum, line) => sum + line.promoDiscount, 0n);
    const linePlatformTotal = lines.reduce(
      (sum, line) => sum + line.promoDiscountBornByPlatform,
      0n,
    );

    expect(orderRow.promoDiscount).toBe(applied.discount);
    expect(lineDiscountTotal).toBe(orderRow.promoDiscount);
    expect(linePlatformTotal).toBe(orderRow.promoDiscountBornByPlatform);

    // The discount actually reached the amount charged, rather than being recorded and
    // then ignored.
    const lineCapturedTotal = lines.reduce((sum, line) => sum + line.capturedTotal, 0n);
    expect(orderRow.capturedTotal).toBe(lineCapturedTotal);
    expect(result.amountDue).toBe(orderRow.capturedTotal);
  });
});
