import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { orderLine } from "@/db/schema/order";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError, NotFoundError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { createShipmentForOrderLine, getShipment, getShipmentHistory } from "./service";
import { MockDeliveryProvider } from "./adapters/mock";
import { assertSimulatorEnabled, simulateShipmentStatus } from "./simulator";
import type { ShipmentStatus } from "./adapters/types";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const JAN = (day: number): Date => new Date(Date.UTC(2026, 0, day));
const period = (from: number, to: number): Period => ({ start: JAN(from), end: JAN(to) });
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const CONTACT = { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" };

let eventCounter = 0;
function nextEventId(): string {
  eventCounter += 1;
  const id = `simulator-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

async function seedShipment() {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
  await addCartLine(db, { userId: renterId, cartId, itemId, qty: 1, period: period(1, 3), destinationAddressId: addressId });
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  const created = await createShipmentForOrderLine(
    db,
    { orderLineId: line.id, origin: CONTACT, destination: CONTACT, weightKg: 1, volumeM3: 0.01, itemDescription: "Barang", itemValue: 100_000n },
    new MockDeliveryProvider(),
  );

  return { orderLineId: line.id, ...created };
}

describe("assertSimulatorEnabled — blocked in production (DoD)", () => {
  it("throws in production", () => {
    expect(() => assertSimulatorEnabled("production")).toThrow(UnauthorizedError);
  });

  it("allows development and test", () => {
    expect(() => assertSimulatorEnabled("development")).not.toThrow();
    expect(() => assertSimulatorEnabled("test")).not.toThrow();
  });
});

describe("simulateShipmentStatus", () => {
  it("is blocked in production before touching the database", async () => {
    const { shipmentId } = await seedShipment();
    await expect(
      simulateShipmentStatus(db, { shipmentId, toStatus: "delivered", nodeEnv: "production" }),
    ).rejects.toThrow(UnauthorizedError);

    const row = await getShipment(db, shipmentId);
    expect(row?.status).toBe("requested"); // untouched
  });

  it("writes the SAME way a real webhook would — through applyShipmentStatus", async () => {
    const { shipmentId } = await seedShipment();
    const result = await simulateShipmentStatus(db, { shipmentId, toStatus: "picked_up" });

    expect(result.changed).toBe(true);
    const row = await getShipment(db, shipmentId);
    expect(row?.status).toBe("picked_up");

    const history = await getShipmentHistory(db, shipmentId);
    expect(history[history.length - 1]).toMatchObject({ fromStatus: "requested", toStatus: "picked_up", rawProviderStatus: null });
  });

  it("covers every internal status plan §9 needs for Fase 8 (DoD)", async () => {
    const allStatuses: ShipmentStatus[] = [
      "requested",
      "picked_up",
      "in_transit",
      "on_hold",
      "delivered",
      "failed",
      "cancelled",
      "returning",
      "returned",
      "disposed",
    ];

    for (const toStatus of allStatuses) {
      const { shipmentId } = await seedShipment();
      await simulateShipmentStatus(db, { shipmentId, toStatus });
      const row = await getShipment(db, shipmentId);
      expect(row?.status).toBe(toStatus);
    }
  });

  it("setting the same status twice is a harmless no-op, not a duplicate history row", async () => {
    const { shipmentId } = await seedShipment();
    await simulateShipmentStatus(db, { shipmentId, toStatus: "in_transit" });
    const result = await simulateShipmentStatus(db, { shipmentId, toStatus: "in_transit" });

    expect(result.changed).toBe(false);
    const history = await getShipmentHistory(db, shipmentId);
    expect(history.filter((h) => h.toStatus === "in_transit")).toHaveLength(1);
  });

  it("rejects an unknown shipment id", async () => {
    await expect(
      simulateShipmentStatus(db, { shipmentId: "does-not-exist", toStatus: "delivered" }),
    ).rejects.toThrow(NotFoundError);
  });
});
