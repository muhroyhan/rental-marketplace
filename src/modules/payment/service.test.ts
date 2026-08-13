import { describe, it, expect, afterEach } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { order, orderLine } from "@/db/schema/order";
import { item } from "@/db/schema/catalog";
import { paymentIntent, debtClaim } from "@/db/schema/payment";
import { reservation } from "@/db/schema/availability";
import { Fixtures } from "@/db/testing/fixtures";
import { NotFoundError, UnauthorizedError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import {
  assertOrderFullyCaptured,
  capturedForOrder,
  platformCashForOrder,
  renterReservedBalance,
  renterSpendableBalance,
} from "@/modules/ledger/service";
import { cancelOrder, checkout } from "@/modules/order/service";
import { MockGateway } from "@/integrations/payment/gateway";
import {
  expirePaymentIntents,
  handlePaymentSucceededWebhook,
  requestGatewayCharge,
  retryPayment,
} from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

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
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  return { renterId, cartId, itemId, addressId, ...result };
}

describe("gateway call happens outside the checkout transaction (review A5/C3)", () => {
  it("uses payment_intent.id as the idempotency key, not anything cart-derived", async () => {
    const seeded = await seedCheckout();
    const gateway = new MockGateway();

    await requestGatewayCharge(db, gateway, seeded.paymentIntentId);

    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0].idempotencyKey).toBe(seeded.paymentIntentId);

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, seeded.paymentIntentId));
    expect(intent.state).toBe("awaiting_gateway");
    expect(intent.gatewayReference).toBe(`mock-${seeded.paymentIntentId}`);
  });

  it("C1: a gateway TIMEOUT leaves balance held, not debited, and the intent recoverable", async () => {
    const seeded = await seedCheckout();
    await fixtures.creditBalance(seeded.renterId, 60_000n);

    // Re-checkout so the balance is picked up by the funding plan.
    const second = await (async () => {
      const cartId = await fixtures.createCart(seeded.renterId);
      const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
      await addCartLine(db, { userId: seeded.renterId,
        cartId,
        itemId,
        qty: 1,
        period: period(10, 12),
        destinationAddressId: seeded.addressId,
      });
      const result = await checkout(db, { cartId, renterId: seeded.renterId });
      fixtures.trackOrder(result.orderId);
      return result;
    })();

    expect(second.balancePortion).toBe(60_000n);

    const gateway = new MockGateway();
    gateway.setBehaviour("timeout");
    const outcome = await requestGatewayCharge(db, gateway, second.paymentIntentId);

    // Unknown, not failed: intent stays pending so BOTH endings remain reachable.
    expect(outcome.state).toBe("pending");
    expect(await renterReservedBalance(db, seeded.renterId)).toBe(60_000n);
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(0n);
  });

  it("C1: after a timeout the charge may still succeed — the webhook captures normally", async () => {
    const seeded = await seedCheckout();
    const gateway = new MockGateway();
    gateway.setBehaviour("timeout");
    await requestGatewayCharge(db, gateway, seeded.paymentIntentId);

    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    expect(outcome.status).toBe("captured");
  });

  it("C1: after a timeout, expiry releases the hold instead", async () => {
    const seeded = await seedCheckout();
    await fixtures.creditBalance(seeded.renterId, 40_000n);

    const cartId = await fixtures.createCart(seeded.renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: seeded.renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(20, 22),
      destinationAddressId: seeded.addressId,
    });
    const second = await checkout(db, { cartId, renterId: seeded.renterId });
    fixtures.trackOrder(second.orderId);

    const gateway = new MockGateway();
    gateway.setBehaviour("timeout");
    await requestGatewayCharge(db, gateway, second.paymentIntentId);

    const expired = await expirePaymentIntents(db, {
      now: new Date(second.expiresAt.getTime() + 1000),
    });
    expect(expired).toBeGreaterThanOrEqual(1);

    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(40_000n);
    expect(await renterReservedBalance(db, seeded.renterId)).toBe(0n);
  });
});

describe("retry payment (review C5)", () => {
  it("cancels the old intent before minting a new one, so only one is ever active", async () => {
    const seeded = await seedCheckout();

    const replacementId = await retryPayment(db, { orderId: seeded.orderId, renterId: seeded.renterId });
    expect(replacementId).not.toBe(seeded.paymentIntentId);

    const intents = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.orderId, seeded.orderId));
    expect(intents).toHaveLength(2);

    const active = intents.filter((i) => ["pending", "awaiting_gateway"].includes(i.state));
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(replacementId);
  });

  it("a late success on the retired intent is refunded, not captured twice", async () => {
    const seeded = await seedCheckout();
    const replacementId = await retryPayment(db, { orderId: seeded.orderId, renterId: seeded.renterId });

    // The FIRST intent's charge lands after all.
    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    expect(outcome.status).toBe("intent_not_active");
    if (outcome.status === "intent_not_active") {
      expect(outcome.refunded).toBeGreaterThan(0n);
    }
    // The renter gets the money back as Platform Balance (plan §7.1).
    expect(await renterSpendableBalance(db, seeded.renterId)).toBeGreaterThan(0n);

    const [replacement] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, replacementId));
    expect(replacement.state).toBe("pending");
  });
});

describe("payment webhook (review C4, D1, D3, B2)", () => {
  it("C4: the same event delivered 3x is processed exactly once", async () => {
    const seeded = await seedCheckout();
    const eventId = nextEventId();

    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      outcomes.push(
        await handlePaymentSucceededWebhook(db, {
          provider: "mock",
          providerEventId: eventId,
          paymentIntentId: seeded.paymentIntentId,
        }),
      );
    }

    expect(outcomes[0].status).toBe("captured");
    expect(outcomes[1].status).toBe("duplicate");
    expect(outcomes[2].status).toBe("duplicate");

    // One capture, not three.
    expect(await capturedForOrder(db, seeded.orderId)).toBe(seeded.capturedTotal);
  });

  it("captures, moves the line forward, and confirms the hold", async () => {
    const seeded = await seedCheckout();

    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });
    expect(outcome.status).toBe("captured");

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, seeded.orderId));
    expect(lines[0].status).toBe("awaitingConfirmation");

    const holds = await db
      .select()
      .from(reservation)
      .where(eq(reservation.itemId, seeded.itemId));
    expect(holds[0].state).toBe("confirmed");
    expect(holds[0].expiresAt).toBeNull();

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, seeded.paymentIntentId));
    expect(intent.state).toBe("succeeded");
  });

  it("D1: a success arriving AFTER auto-cancel does not resurrect the order", async () => {
    const seeded = await seedCheckout();
    await cancelOrder(db, { orderId: seeded.orderId, reason: "payment_expired" });

    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    expect(outcome.status).toBe("order_already_closed");
    if (outcome.status === "order_already_closed") {
      expect(outcome.refunded).toBe(seeded.gatewayPortion);
    }

    // Order stays dead...
    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, seeded.orderId));
    expect(lines.every((line) => line.status === "cancelled")).toBe(true);

    // ...no inventory is re-acquired for it...
    const active = await db
      .select()
      .from(reservation)
      .where(
        and(
          eq(reservation.itemId, seeded.itemId),
          inArray(reservation.state, ["hold", "confirmed"]),
        ),
      );
    expect(active).toHaveLength(0);

    // ...and the compensating refund is recorded rather than the money vanishing.
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(seeded.gatewayPortion);
  });

  it("D3: `lost` inventory cancels the line with reason inventory_lost and refunds 100%", async () => {
    const seeded = await seedCheckout();

    // The cron releases the hold, then a rival takes the freed slot before the webhook.
    await db
      .update(reservation)
      .set({ state: "released" })
      .where(eq(reservation.itemId, seeded.itemId));

    const rivalRenter = await fixtures.createUser();
    const rivalCart = await fixtures.createCart(rivalRenter);
    const rivalAddress = await fixtures.createUserAddress(rivalRenter);
    await addCartLine(db, { userId: rivalRenter,
      cartId: rivalCart,
      itemId: seeded.itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: rivalAddress,
    });
    const rival = await checkout(db, { cartId: rivalCart, renterId: rivalRenter });
    fixtures.trackOrder(rival.orderId);

    const outcome = await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    expect(outcome.status).toBe("inventory_lost");
    if (outcome.status === "inventory_lost") {
      expect(outcome.refunded).toBe(seeded.gatewayPortion);
    }

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, seeded.orderId));
    expect(lines[0].status).toBe("cancelled");
    expect(lines[0].cancelReason).toBe("inventory_lost");
    expect(await renterSpendableBalance(db, seeded.renterId)).toBe(seeded.gatewayPortion);
  });
});

describe("ledger invariants after capture (review B1/B2)", () => {
  it("B1: sum of captures equals capturedTotal, gateway-only order", async () => {
    const seeded = await seedCheckout({ deposit: 250_000n });

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    await expect(
      assertOrderFullyCaptured(db, seeded.orderId, seeded.capturedTotal),
    ).resolves.toBeUndefined();

    // With no balance leg, all of it arrived as real cash.
    expect(await platformCashForOrder(db, seeded.orderId)).toBe(seeded.capturedTotal);
  });

  it("B2: split payment — sum of BOTH captures equals capturedTotal", async () => {
    const renterId = await fixtures.createUser();
    const addressId = await fixtures.createUserAddress(renterId);
    await fixtures.creditBalance(renterId, 70_000n);

    const cartId = await fixtures.createCart(renterId);
    const itemId = await fixtures.createItem({
      quantity: 1,
      deposit: 120_000n,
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
    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    expect(result.balancePortion).toBe(70_000n);
    expect(result.gatewayPortion).toBeGreaterThan(0n);

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    await expect(
      assertOrderFullyCaptured(db, result.orderId, result.capturedTotal),
    ).resolves.toBeUndefined();

    // Only the gateway leg is new cash — spending existing balance is not (see the sign
    // convention in modules/ledger/service).
    expect(await platformCashForOrder(db, result.orderId)).toBe(result.gatewayPortion);
    expect(await capturedForOrder(db, result.orderId)).toBe(result.capturedTotal);
    expect(await renterReservedBalance(db, renterId)).toBe(0n);
  });

  it("E2: the debt repayment is captured separately and is NOT part of capturedTotal", async () => {
    const renterId = await fixtures.createUser();
    const addressId = await fixtures.createUserAddress(renterId);
    const cartId = await fixtures.createCart(renterId);
    const itemId = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    await addCartLine(db, { userId: renterId,
      cartId,
      itemId,
      qty: 1,
      period: period(1, 3),
      destinationAddressId: addressId,
    });
    await fixtures.createDebtClaim(renterId, 50_000n);

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);
    expect(result.amountDue).toBe(result.capturedTotal + 50_000n);

    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: result.paymentIntentId,
    });

    // The order captured only its own value; the debt is its own ledger transaction.
    await expect(
      assertOrderFullyCaptured(db, result.orderId, result.capturedTotal),
    ).resolves.toBeUndefined();

    const [claim] = await db.select().from(debtClaim).where(eq(debtClaim.userId, renterId));
    expect(claim.state).toBe("settled");
    // Debt cleared: balance is back to zero, not credited with the repayment.
    expect(await renterSpendableBalance(db, renterId)).toBe(0n);
  });

  it("every ledger transaction for a captured order sums to zero", async () => {
    const seeded = await seedCheckout({ deposit: 99_999n });
    await handlePaymentSucceededWebhook(db, {
      provider: "mock",
      providerEventId: nextEventId(),
      paymentIntentId: seeded.paymentIntentId,
    });

    const [orderRow] = await db.select().from(order).where(eq(order.id, seeded.orderId));
    await expect(
      assertOrderFullyCaptured(db, seeded.orderId, orderRow.capturedTotal),
    ).resolves.toBeUndefined();
  });
});

describe("delivery fee allocation across order lines (review F1)", () => {
  it("a group's fee splits across N lines and sums back exactly", async () => {
    const renterId = await fixtures.createUser();
    const addressId = await fixtures.createUserAddress(renterId);
    const cartId = await fixtures.createCart(renterId);

    // Three lines in ONE delivery group: same store, destination, courier and period.
    const first = await fixtures.createItem({ quantity: 1, weightKg: 1, rentalPriceTier: TIER });
    const [{ storeId }] = await db
      .select({ storeId: item.storeId })
      .from(item)
      .where(eq(item.id, first));

    const ids = [first];
    for (let i = 0; i < 2; i++) {
      ids.push(
        await fixtures.createItemInStore(storeId, {
          quantity: 1,
          weightKg: 1,
          rentalPriceTier: TIER,
        }),
      );
    }
    for (const itemId of ids) {
      await addCartLine(db, { userId: renterId,
        cartId,
        itemId,
        qty: 1,
        period: period(1, 3),
        destinationAddressId: addressId,
        fleetId: "motor",
      });
    }

    const result = await checkout(db, { cartId, renterId });
    fixtures.trackOrder(result.orderId);

    const lines = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
    expect(lines).toHaveLength(3);

    const totalDelivery = lines.reduce((sum, line) => sum + line.deliveryFee, 0n);
    // motor's flat fee, split three ways with nothing lost — 5000+5000+5000, never 14.999.
    expect(totalDelivery).toBe(15_000n);
  });
});

// ===========================================================================
// R2.3 — retryPayment proves the caller owns the order
// ===========================================================================

describe("retryPayment ownership (R2.3)", () => {
  it("refuses a renter who does not own the order", async () => {
    const seeded = await seedCheckout();
    const attacker = await fixtures.createUser();

    await expect(
      retryPayment(db, { orderId: seeded.orderId, renterId: attacker }),
    ).rejects.toThrow(UnauthorizedError);

    // The live intent must be untouched — the attack's payoff was cancelling it.
    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, seeded.paymentIntentId));
    expect(intent.state).not.toBe("cancelled");
  });

  it("refuses an order id that does not exist, without leaking that fact as a conflict", async () => {
    const attacker = await fixtures.createUser();
    await expect(
      retryPayment(db, { orderId: "does-not-exist", renterId: attacker }),
    ).rejects.toThrow(NotFoundError);
  });

  it("the real owner still gets a replacement intent", async () => {
    const seeded = await seedCheckout();

    const replacementId = await retryPayment(db, {
      orderId: seeded.orderId,
      renterId: seeded.renterId,
    });
    expect(replacementId).not.toBe(seeded.paymentIntentId);
  });
});
