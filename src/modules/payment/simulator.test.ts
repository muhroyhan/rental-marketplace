import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { paymentIntent } from "@/db/schema/payment";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout } from "@/modules/order/service";
import { assertPaymentSimulatorEnabled, simulatePaymentSucceeded } from "./simulator";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });

describe("assertPaymentSimulatorEnabled", () => {
  it("throws in production", () => {
    expect(() => assertPaymentSimulatorEnabled("production")).toThrow(UnauthorizedError);
  });

  it("permits development and test", () => {
    expect(() => assertPaymentSimulatorEnabled("development")).not.toThrow();
    expect(() => assertPaymentSimulatorEnabled("test")).not.toThrow();
  });
});

describe("simulatePaymentSucceeded", () => {
  async function seedPaidableOrder() {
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
    return result;
  }

  it("refuses to run in production even when the intent is valid", async () => {
    const { paymentIntentId } = await seedPaidableOrder();

    await expect(
      simulatePaymentSucceeded(db, { paymentIntentId, nodeEnv: "production" }),
    ).rejects.toThrow(UnauthorizedError);

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, paymentIntentId));
    expect(intent.state).toBe("pending");
  });

  it("captures the payment through the real webhook handler", async () => {
    const { orderId, paymentIntentId } = await seedPaidableOrder();

    const outcome = await simulatePaymentSucceeded(db, {
      paymentIntentId,
      nodeEnv: "development",
    });
    expect(outcome).toEqual({ status: "captured", orderId });

    const [intent] = await db
      .select()
      .from(paymentIntent)
      .where(eq(paymentIntent.id, paymentIntentId));
    expect(intent.state).toBe("succeeded");
  });

  it("mints a fresh providerEventId per call, so a second call is a real capture attempt not a replay", async () => {
    const { paymentIntentId } = await seedPaidableOrder();

    await simulatePaymentSucceeded(db, { paymentIntentId, nodeEnv: "development" });
    // Same intent, new event id: the handler sees a live event against an already-succeeded
    // intent and reports that, rather than silently reporting `duplicate`.
    const second = await simulatePaymentSucceeded(db, {
      paymentIntentId,
      nodeEnv: "development",
    });
    expect(second.status).not.toBe("duplicate");
  });
});
