import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { cart, deliveryGroup } from "@/db/schema/cart";
import { item } from "@/db/schema/catalog";
import { promoCode } from "@/db/schema/promo";
import { eq } from "drizzle-orm";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { reservePromoUsage } from "@/modules/promo/service";
import {
  addCartLine,
  applyPromoToCart,
  listCartLines,
  removeCartLine,
  removePromoFromCart,
  revalidateCartPromo,
  updateCartLineQty,
} from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (fromDay: number, toDay: number): Period => ({ start: JAN(fromDay), end: JAN(toDay) });

const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 10_000n };

async function storeIdOf(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  return row.storeId;
}

describe("cart: cross-store composition", () => {
  it("a renter can build a cart spanning 2+ different stores", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);

    const itemA = await fixtures.createItem({ weightKg: 2, rentalPriceTier: TIER });
    const itemB = await fixtures.createItem({ weightKg: 2, rentalPriceTier: TIER });

    await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemA,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemB,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });

    const lines = await listCartLines(db, cartId);
    expect(lines).toHaveLength(2);
    expect(new Set(lines.map((l) => l.storeId)).size).toBe(2);
    // Different stores can never share a delivery_group even with identical dest/period.
    expect(lines[0].deliveryGroupId).not.toBe(lines[1].deliveryGroupId);
  });

  it("rejects adding more than is available, without inserting a reservation (read-only check)", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ quantity: 2, rentalPriceTier: TIER });

    await expect(
      addCartLine(db, { userId: renterId, cartId, itemId, qty: 3, period: period(1, 3), destinationAddressId: addressId }),
    ).rejects.toThrow(ConflictError);

    const lines = await listCartLines(db, cartId);
    expect(lines).toHaveLength(0);
  });
});

describe("cart: combine delivery (plan §6)", () => {
  it("two items, same store, same destination/period -> ONE delivery_group, ONE fee", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);

    const itemA = await fixtures.createItem({ weightKg: 5, rentalPriceTier: TIER });
    const itemB = await fixtures.createItemInStore(await storeIdOf(itemA), {
      weightKg: 5,
      rentalPriceTier: TIER,
    });

    const resultA = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemA,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });
    const resultB = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemB,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });

    expect(resultB.deliveryGroupId).toBe(resultA.deliveryGroupId);
    expect(resultB.combineNote).toBeUndefined();

    const [group] = await db.select().from(deliveryGroup).where(eq(deliveryGroup.id, resultA.deliveryGroupId));
    expect(group.totalWeightKg).toBe(10);

    // ONE fee for the group, not one per line.
    const lines = await listCartLines(db, cartId);
    const totalDeliveryCharged = lines.reduce((sum, l) => sum + l.deliveryFeeShare, 0n);
    expect(totalDeliveryCharged).toBe(group.deliveryFee);
  });

  it("THE 5-syarat failure DoD scenario: matches on 4/5 conditions, fails capacity -> clear split, no crash", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);

    const itemA = await fixtures.createItem({ weightKg: 15, quantity: 5, rentalPriceTier: TIER });
    const itemB = await fixtures.createItemInStore(await storeIdOf(itemA), {
      weightKg: 15,
      quantity: 5,
      rentalPriceTier: TIER,
    });

    const resultA = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemA,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor", // 15kg fits motor (max 20kg) alone
    });
    expect(resultA.combineNote).toBeUndefined();

    // Second 15kg line: same store/destination/courier/period as the first (conditions
    // 1-4 all satisfied) but 15+15=30kg > motor's 20kg cap — condition 5 fails.
    const resultB = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemB,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });

    expect(resultB.combineNote).toBeDefined();
    expect(resultB.combineNote?.reasons).toEqual(["exceeds_fleet_capacity"]);
    // Not combined — a second, standalone group was created instead of throwing.
    expect(resultB.deliveryGroupId).not.toBe(resultA.deliveryGroupId);

    const groups = await db.select().from(deliveryGroup).where(eq(deliveryGroup.cartId, cartId));
    expect(groups).toHaveLength(2);
  });

  it("removing a line from a combined group shrinks it back to solo, then deletes it when empty", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);

    const itemA = await fixtures.createItem({ weightKg: 5, rentalPriceTier: TIER });
    const itemB = await fixtures.createItemInStore(await storeIdOf(itemA), {
      weightKg: 5,
      rentalPriceTier: TIER,
    });

    const resultA = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemA,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });
    const resultB = await addCartLine(db, { userId: renterId,
      cartId,
      itemId: itemB,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });
    expect(resultB.deliveryGroupId).toBe(resultA.deliveryGroupId);

    const linesBefore = await listCartLines(db, cartId);
    const lineIdForB = linesBefore.find((l) => l.itemId === itemB)!.id;
    await removeCartLine(db, lineIdForB, renterId);

    const [group] = await db.select().from(deliveryGroup).where(eq(deliveryGroup.id, resultA.deliveryGroupId));
    expect(group.totalWeightKg).toBe(5);

    const lineIdForA = linesBefore.find((l) => l.itemId === itemA)!.id;
    await removeCartLine(db, lineIdForA, renterId);
    const remaining = await db.select().from(deliveryGroup).where(eq(deliveryGroup.id, resultA.deliveryGroupId));
    expect(remaining).toHaveLength(0);
  });

  it("updateCartLineQty rejects a change that would blow the group's fleet capacity", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 5, quantity: 10, rentalPriceTier: TIER });

    const result = await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 2, // 10kg, well within motor
      period: period(1, 3),
      destinationAddressId: addressId,
      fleetId: "motor",
    });

    const lines = await listCartLines(db, cartId);
    await expect(updateCartLineQty(db, lines[0].id, 6, renterId)).rejects.toThrow(ConflictError); // 30kg > 20kg
    await updateCartLineQty(db, lines[0].id, 3, renterId); // 15kg, still fine

    const [group] = await db.select().from(deliveryGroup).where(eq(deliveryGroup.id, result.deliveryGroupId));
    expect(group.totalWeightKg).toBe(15);
  });
});

describe("cart: promo apply + re-validation", () => {
  it("applies a valid promo and stores a snapshot on the cart", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 20n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });

    const application = await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    expect(application.ok).toBe(true);

    const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoCodeId).toBe(promoCodeId);
    expect(cartRow.promoDiscountSnapshot).toBeGreaterThan(0n);
    expect(cartRow.promoInvalidReason).toBeNull();
  });

  it("an ineligible promo is never attached in the first place", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({
      value: 10n,
      type: "percent",
      minTransaction: 999_999_999n,
    });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });

    const application = await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    expect(application).toEqual({ ok: false, reason: "below_min_transaction" });

    const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoCodeId).toBeNull();
  });

  it("keeps promoCodeId and records a clear reason when a previously-valid promo stops being valid", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, quantity: 5, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 15n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 3, period: period(1, 8), destinationAddressId: addressId });
    const applied = await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    expect(applied.ok).toBe(true);

    // A rule change makes the promo ineligible for the cart as it currently stands.
    await db
      .update(promoCode)
      .set({ minTransaction: 999_999_999n })
      .where(eq(promoCode.id, promoCodeId));

    // Any cart mutation must re-validate — here, shrinking the qty.
    const lines = await listCartLines(db, cartId);
    await updateCartLineQty(db, lines[0].id, 1, renterId);

    const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoCodeId).toBe(promoCodeId); // NOT cleared
    expect(cartRow.promoInvalidReason).toBe("below_min_transaction");
    expect(cartRow.promoDiscountSnapshot).toBeNull();
  });

  it("revalidateCartPromo recovers the discount once the cart becomes eligible again", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, quantity: 5, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 15n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });
    const applied = await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    expect(applied.ok).toBe(true);

    await db
      .update(promoCode)
      .set({ minTransaction: 999_999_999n })
      .where(eq(promoCode.id, promoCodeId));
    const lines = await listCartLines(db, cartId);
    await updateCartLineQty(db, lines[0].id, 1, renterId); // no-op qty, but still re-validates
    let [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoInvalidReason).toBe("below_min_transaction");

    // The rule reverts (e.g. admin fixes a mistaken minTransaction) — re-validation recovers it.
    await db.update(promoCode).set({ minTransaction: 0n }).where(eq(promoCode.id, promoCodeId));
    const application = await revalidateCartPromo(db, cartId);

    expect(application?.ok).toBe(true);
    [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoInvalidReason).toBeNull();
    expect(cartRow.promoDiscountSnapshot).toBeGreaterThan(0n);
  });

  /**
   * Audit U1.14 — the gap the three cart mutations cannot close.
   *
   * `addCartLine`/`removeCartLine`/`updateCartLineQty` already revalidate, so the snapshot
   * tracks the CART. It does not track the PROMO: expiry, start date, a quota another
   * renter exhausted, and the per-user limit all invalidate a code with nobody touching
   * this cart, so no mutation fires and the stale discount survives all the way to
   * checkout. `/checkout` now revalidates on render for exactly this reason — the renter
   * gets the banner instead of a `ConflictError` thrown from inside `checkout`.
   */
  it("catches a promo that expired with no cart mutation in between", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });
    expect((await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId })).ok).toBe(true);

    // Time passes. The cart is untouched, so nothing has re-validated it and the renter is
    // still being shown a discount.
    await db
      .update(promoCode)
      .set({ endsAt: new Date(Date.now() - 60_000) })
      .where(eq(promoCode.id, promoCodeId));

    let [stale] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(stale.promoInvalidReason).toBeNull();
    expect(stale.promoDiscountSnapshot).toBeGreaterThan(0n);

    const application = await revalidateCartPromo(db, cartId);

    expect(application).toEqual({ ok: false, reason: "expired" });
    [stale] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(stale.promoInvalidReason).toBe("expired");
    expect(stale.promoDiscountSnapshot).toBeNull();
    expect(stale.promoCodeId).toBe(promoCodeId); // still attached, so the banner can name it
  });

  it("catches a quota another renter exhausted, with no cart mutation in between", async () => {
    const renterId = await fixtures.createUser();
    const otherRenterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent", quota: 1 });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });
    expect((await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId })).ok).toBe(true);

    // Somebody else takes the last redemption. Nothing in THIS cart changed.
    const { usageId } = await reservePromoUsage(db, {
      promoCodeId,
      userId: otherRenterId,
      lines: [{ storeId: "s", categoryId: "c", rentSubtotal: 500_000n, deliveryFee: 0n }],
    });
    fixtures.trackPromoUsage(usageId);

    const application = await revalidateCartPromo(db, cartId);

    expect(application).toEqual({ ok: false, reason: "quota_exhausted" });
    const [row] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(row.promoInvalidReason).toBe("quota_exhausted");
    expect(row.promoDiscountSnapshot).toBeNull();
  });

  it("removePromoFromCart clears the code explicitly (the one path that legitimately clears it)", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
    const promoCodeId = await fixtures.createPromoCode({ value: 10n, type: "percent" });

    await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 8), destinationAddressId: addressId });
    await applyPromoToCart(db, { cartId, promoCodeId, userId: renterId });
    await removePromoFromCart(db, cartId);

    const [cartRow] = await db.select().from(cart).where(eq(cart.id, cartId));
    expect(cartRow.promoCodeId).toBeNull();
    expect(cartRow.promoDiscountSnapshot).toBeNull();
  });
});

/**
 * `checkout` (order/service.ts) marks the cart `converted` but never deletes its lines, so a
 * `cartId`/`cartLineId` handed to any of these stayed a valid FK reference even after the cart
 * was already checked out — nothing previously stopped a mutation from landing on it. Under the
 * E2E suite's heavy artificial concurrency (many tests sharing one persona's one real cart),
 * this was the actual mechanism behind flakes previously mischaracterized as generic
 * "SERIALIZABLE contention": one test's `addCartLine` would silently land in another test's
 * cart moments after it converted, consuming real stock for an order that already closed
 * without it — surfacing as an unrelated, hard-to-attribute "Stok tidak cukup" elsewhere.
 */
describe("cart: mutations reject an inactive cart", () => {
  it("addCartLine, removeCartLine, and updateCartLineQty all refuse a converted cart", async () => {
    const renterId = await fixtures.createUser();
    const cartId = await fixtures.createCart(renterId);
    const addressId = await fixtures.createUserAddress(renterId);
    const itemId = await fixtures.createItem({ weightKg: 2, rentalPriceTier: TIER });

    const { cartLineId } = await addCartLine(db, {
      userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });

    await db.update(cart).set({ status: "converted" }).where(eq(cart.id, cartId));

    await expect(
      addCartLine(db, {
        userId: renterId,
        cartId,
        itemId,
        qty: 1,
        period: period(1, 3),
        destinationAddressId: addressId,
      }),
    ).rejects.toThrow(ConflictError);
    await expect(removeCartLine(db, cartLineId, renterId)).rejects.toThrow(ConflictError);
    await expect(updateCartLineQty(db, cartLineId, 2, renterId)).rejects.toThrow(ConflictError);

    // The line from before conversion is untouched — none of the rejected calls mutated it.
    const [line] = await listCartLines(db, cartId);
    expect(line.qty).toBe(1);
  });
});
