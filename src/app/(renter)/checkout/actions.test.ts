import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { paymentIntent } from "@/db/schema/payment";
import { Fixtures } from "@/db/testing/fixtures";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout } from "@/modules/order/service";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUserId = vi.hoisted(() => ({ value: "" }));
vi.mock("@/lib/session", () => ({
  requireSession: async () => {
    if (!currentUserId.value) throw new Error("test did not set a current user");
    return { user: { id: currentUserId.value } };
  },
  getSession: async () => (currentUserId.value ? { user: { id: currentUserId.value } } : null),
}));

const { getPaymentStatusAction, retryPaymentAction } = await import("./actions");

const fixtures = new Fixtures();
beforeEach(() => {
  currentUserId.value = "";
});
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });

async function seedOrder() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({
    quantity: 1,
    weightKg: 1,
    rentalPriceTier: { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n },
  });
  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(1, 3),
    destinationAddressId: addressId,
  });
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  return { renterId, ...result };
}

/**
 * `orderId` and `paymentIntentId` both arrive from the client on these actions, so both need
 * checking — an order the caller does not own must not leak its payment state, and must not be
 * re-chargeable by a stranger.
 */
describe("checkout Server Actions — order ownership", () => {
  it("refuses to report payment status for another renter's order", async () => {
    const { orderId, paymentIntentId } = await seedOrder();
    currentUserId.value = await fixtures.createUser();

    const result = await getPaymentStatusAction({ orderId, paymentIntentId });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");
  });

  it("refuses to retry payment on another renter's order, leaving the intent untouched", async () => {
    const { orderId, paymentIntentId } = await seedOrder();
    currentUserId.value = await fixtures.createUser();

    const result = await retryPaymentAction(orderId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, paymentIntentId));
    expect(intent.state).toBe("pending");
  });

  it("rejects a payment intent that belongs to a different order", async () => {
    const first = await seedOrder();
    const second = await seedOrder();
    currentUserId.value = first.renterId;

    const result = await getPaymentStatusAction({
      orderId: first.orderId,
      paymentIntentId: second.paymentIntentId,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("CONFLICT");
  });

  it("lets the owner read status and retry — the retry retires the old intent for a new one", async () => {
    const { renterId, orderId, paymentIntentId } = await seedOrder();
    currentUserId.value = renterId;

    const status = await getPaymentStatusAction({ orderId, paymentIntentId });
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.value.state).toBe("pending");

    const retried = await retryPaymentAction(orderId);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    expect(retried.value.paymentIntentId).not.toBe(paymentIntentId);

    const [old] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, paymentIntentId));
    expect(old.state).toBe("cancelled");

    const [replacement] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, retried.value.paymentIntentId));
    // `requestGatewayCharge` ran against the replacement, so it is ready to be paid.
    expect(replacement.state).toBe("awaiting_gateway");
  });
});
