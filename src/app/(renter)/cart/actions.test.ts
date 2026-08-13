import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { cartLine } from "@/db/schema/cart";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";

/**
 * `revalidatePath` needs Next's request store, which does not exist under vitest. The actions
 * call it purely for cache invalidation, so stubbing it leaves the guard logic under test
 * untouched.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/**
 * The session is the ONE thing a Server Action must not take from its arguments, so it cannot
 * be passed in from a test either — it is stubbed here so each case can act as a chosen user.
 */
const currentUserId = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/session", () => ({
  requireSession: async () => {
    if (!currentUserId.value) throw new Error("test did not set a current user");
    return { user: { id: currentUserId.value } };
  },
  getSession: async () =>
    currentUserId.value ? { user: { id: currentUserId.value } } : null,
}));

const { updateQtyAction, removeLineAction } = await import("./actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUserId.value = "";
});
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });

async function seedOwnedCartLine() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: 5,
    weightKg: 1,
    rentalPriceTier: { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n },
  });
  const line = await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(1, 3),
    destinationAddressId: addressId,
  });
  return { renterId, cartId, cartLineId: line.cartLineId };
}

/**
 * `cart.service.removeCartLine` / `updateCartLineQty` do NOT verify `cart.renterId`
 * themselves (UI plan §2.1's flagged exception), so the Server Action layer is the only thing
 * standing between one renter and another renter's cart. These assert the guard bites BEFORE
 * the service call, not merely that an error surfaces afterwards.
 */
describe("cart Server Actions — ownership enforcement", () => {
  it("rejects updateQtyAction on another renter's cart line", async () => {
    const { cartLineId } = await seedOwnedCartLine();
    const attackerId = await fixtures.createUser();
    currentUserId.value = attackerId;

    const result = await updateQtyAction(cartLineId, 3);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    // The line is untouched — the guard ran before the service, not after.
    const [row] = await db.select().from(cartLine).where(eq(cartLine.id, cartLineId));
    expect(row.qty).toBe(1);
  });

  it("rejects removeLineAction on another renter's cart line", async () => {
    const { cartLineId } = await seedOwnedCartLine();
    const attackerId = await fixtures.createUser();
    currentUserId.value = attackerId;

    const result = await removeLineAction(cartLineId);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    const rows = await db.select().from(cartLine).where(eq(cartLine.id, cartLineId));
    expect(rows).toHaveLength(1);
  });

  it("reports NOT_FOUND for a cart line that does not exist", async () => {
    const renterId = await fixtures.createUser();
    currentUserId.value = renterId;

    const result = await removeLineAction("00000000-0000-0000-0000-000000000000");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("NOT_FOUND");
  });

  it("allows the owner to update and remove their own line", async () => {
    const { renterId, cartLineId } = await seedOwnedCartLine();
    currentUserId.value = renterId;

    const updated = await updateQtyAction(cartLineId, 2);
    expect(updated.ok).toBe(true);
    const [row] = await db.select().from(cartLine).where(eq(cartLine.id, cartLineId));
    expect(row.qty).toBe(2);

    const removed = await removeLineAction(cartLineId);
    expect(removed.ok).toBe(true);
    const rows = await db.select().from(cartLine).where(eq(cartLine.id, cartLineId));
    expect(rows).toHaveLength(0);
  });

  it("rejects a non-positive quantity before touching the database", async () => {
    const { renterId, cartLineId } = await seedOwnedCartLine();
    currentUserId.value = renterId;

    const result = await updateQtyAction(cartLineId, 0);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("VALIDATION_ERROR");

    const [row] = await db.select().from(cartLine).where(eq(cartLine.id, cartLineId));
    expect(row.qty).toBe(1);
  });
});
