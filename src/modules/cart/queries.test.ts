import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { cart } from "@/db/schema/cart";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "./service";
import * as cartQueries from "./queries";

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
  const itemId = await fixtures.createItem({ quantity: 2, weightKg: 1, rentalPriceTier: TIER });
  const line = await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(1, 3),
    destinationAddressId: addressId,
  });
  return { renterId, cartId, itemId, addressId, cartLineId: line.cartLineId };
}

describe("cart queries — UI plan §11", () => {
  it("getActiveCartForUser finds only the renter's own active cart", async () => {
    const { renterId, cartId } = await seedCartWithLine();
    const otherRenterId = await fixtures.createUser();

    expect((await cartQueries.getActiveCartForUser(db, renterId))?.id).toBe(cartId);
    expect(await cartQueries.getActiveCartForUser(db, otherRenterId)).toBeNull();
  });

  it("getActiveCartForUser ignores a converted cart", async () => {
    const { renterId, cartId } = await seedCartWithLine();
    await db.update(cart).set({ status: "converted" }).where(eq(cart.id, cartId));

    expect(await cartQueries.getActiveCartForUser(db, renterId)).toBeNull();
  });

  it("getOrCreateCartForUser reuses the existing cart, then creates one when there is none", async () => {
    const { renterId, cartId } = await seedCartWithLine();
    expect(await cartQueries.getOrCreateCartForUser(db, renterId)).toBe(cartId);

    const freshRenterId = await fixtures.createUser();
    const created = await cartQueries.getOrCreateCartForUser(db, freshRenterId);
    fixtures.trackCart(created);
    expect(created).toBeTruthy();
    expect(created).not.toBe(cartId);

    // Idempotent: a second call returns the same cart rather than a second one.
    expect(await cartQueries.getOrCreateCartForUser(db, freshRenterId)).toBe(created);
  });

  /**
   * The lookup the Server Action layer relies on to enforce ownership, because
   * `cart.service.{removeCartLine,updateCartLineQty}` do not check `cart.renterId` themselves
   * (UI plan §2.1's flagged exception).
   */
  it("getCartLineOwner reports the owning renter, and null for an unknown line", async () => {
    const { renterId, cartId, cartLineId } = await seedCartWithLine();

    expect(await cartQueries.getCartLineOwner(db, cartLineId)).toEqual({ cartId, renterId });
    expect(
      await cartQueries.getCartLineOwner(db, "00000000-0000-0000-0000-000000000000"),
    ).toBeNull();
  });

  it("listCartLineDisplays carries the item/store names the pricing read does not", async () => {
    const { cartId, cartLineId } = await seedCartWithLine();

    const displays = await cartQueries.listCartLineDisplays(db, cartId);
    expect(displays).toHaveLength(1);
    expect(displays[0].id).toBe(cartLineId);
    expect(displays[0].itemName).toBe("Fixture Item");
    expect(displays[0].storeName).toBe("Fixture Store");
  });

  it("listDeliveryGroups exposes the fee and destination for each group", async () => {
    const { cartId } = await seedCartWithLine();

    const groups = await cartQueries.listDeliveryGroups(db, cartId);
    expect(groups).toHaveLength(1);
    expect(groups[0].deliveryFee).toBeGreaterThan(0n);
    expect(groups[0].addressLabel).toBe("Rumah");
  });
});
