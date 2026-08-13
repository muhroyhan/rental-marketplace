import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { cartLine } from "@/db/schema/cart";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine, removeCartLine, updateCartLineQty, listCartLines } from "./service";

/**
 * Review R2.2 — cart mutations prove ownership in the SERVICE.
 *
 * `removeCartLine`/`updateCartLineQty` took no user identity at all, and `addCartLine`
 * trusted the `cartId` it was handed. Each test here is a second renter reaching for the
 * first one's cart, going straight at the service.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

async function seedCartWithLine() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ quantity: 5, weightKg: 1, rentalPriceTier: TIER });

  const added = await addCartLine(db, {
    userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(10, 12),
    destinationAddressId: addressId,
  });

  return { renterId, cartId, itemId, addressId, cartLineId: added.cartLineId };
}

describe("cart mutations reject a renter who does not own the cart (R2.2)", () => {
  it("addCartLine refuses someone else's cart", async () => {
    const victim = await seedCartWithLine();
    const attacker = await fixtures.createUser();
    const attackerAddress = await fixtures.createUserAddress(attacker);

    await expect(
      addCartLine(db, {
        userId: attacker,
        cartId: victim.cartId,
        itemId: victim.itemId,
        qty: 1,
        period: period(20, 22),
        destinationAddressId: attackerAddress,
      }),
    ).rejects.toThrow(UnauthorizedError);

    // The victim's cart is untouched.
    expect(await listCartLines(db, victim.cartId)).toHaveLength(1);
  });

  it("removeCartLine refuses someone else's line", async () => {
    const victim = await seedCartWithLine();
    const attacker = await fixtures.createUser();

    await expect(removeCartLine(db, victim.cartLineId, attacker)).rejects.toThrow(UnauthorizedError);

    const rows = await db.select().from(cartLine).where(eq(cartLine.id, victim.cartLineId));
    expect(rows).toHaveLength(1);
  });

  it("updateCartLineQty refuses someone else's line", async () => {
    const victim = await seedCartWithLine();
    const attacker = await fixtures.createUser();

    await expect(updateCartLineQty(db, victim.cartLineId, 4, attacker)).rejects.toThrow(
      UnauthorizedError,
    );

    const [row] = await db.select().from(cartLine).where(eq(cartLine.id, victim.cartLineId));
    expect(row.qty).toBe(1);
  });

  it("ownership is checked before the qty rule — an invalid qty from a stranger is still UNAUTHORIZED", async () => {
    const victim = await seedCartWithLine();
    const attacker = await fixtures.createUser();

    // qty 0 would be a ConflictError for the owner; for a stranger the denial must win, so
    // the error type cannot be used to probe which cart lines exist.
    await expect(updateCartLineQty(db, victim.cartLineId, 0, attacker)).rejects.toThrow(
      UnauthorizedError,
    );
  });

  it("the real owner is unaffected", async () => {
    const victim = await seedCartWithLine();

    await updateCartLineQty(db, victim.cartLineId, 3, victim.renterId);
    const [row] = await db.select().from(cartLine).where(eq(cartLine.id, victim.cartLineId));
    expect(row.qty).toBe(3);

    await removeCartLine(db, victim.cartLineId, victim.renterId);
    expect(await listCartLines(db, victim.cartId)).toHaveLength(0);
  });
});
