import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { orderLine } from "@/db/schema/order";
import { webhookEvent } from "@/db/schema/payment";
import { Fixtures } from "@/db/testing/fixtures";
import { NotFoundError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";
import { addCartLine } from "@/modules/cart/service";
import { checkout } from "@/modules/order/service";
import { handlePaymentSucceededWebhook } from "@/modules/payment/service";
import { MockDeliveryProvider } from "./adapters/mock";
import { BiteshipProvider } from "./adapters/biteship";
import {
  createShipmentForOrderLine,
  getShipment,
  getShipmentHistory,
  handleDeliveryWebhook,
  listShipmentsForOrderLine,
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
  const id = `delivery-evt-${Date.now()}-${eventCounter}`;
  fixtures.trackWebhookEvent(id);
  return id;
}

/** A real order_line, paid, sitting at awaitingConfirmation — a valid FK target for shipment. */
async function seedOrderLine(): Promise<{ orderLineId: string }> {
  const renterId = await fixtures.createUser();
  const cartId = await fixtures.createCart(renterId);
  const addressId = await fixtures.createUserAddress(renterId);
  const itemId = await fixtures.createItem({ weightKg: 1, rentalPriceTier: TIER });
  await addCartLine(db, { userId: renterId,
    cartId,
    itemId,
    qty: 1,
    period: period(1, 3),
    destinationAddressId: addressId,
  });
  const result = await checkout(db, { cartId, renterId });
  fixtures.trackOrder(result.orderId);
  await handlePaymentSucceededWebhook(db, {
    provider: "mock",
    providerEventId: nextEventId(),
    paymentIntentId: result.paymentIntentId,
  });

  const [line] = await db.select().from(orderLine).where(eq(orderLine.orderId, result.orderId));
  return { orderLineId: line.id };
}

const CONTACT = { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" };

describe("createShipmentForOrderLine — books through the provider, then persists", () => {
  it("creates a shipment row and its initial history entry", async () => {
    const { orderLineId } = await seedOrderLine();
    const provider = new MockDeliveryProvider();

    const result = await createShipmentForOrderLine(
      db,
      {
        orderLineId,
        origin: CONTACT,
        destination: CONTACT,
        weightKg: 2,
        volumeM3: 0.02,
        itemDescription: "Kamera",
        itemValue: 1_000_000n,
      },
      provider,
    );

    const row = await getShipment(db, result.shipmentId);
    expect(row?.orderLineId).toBe(orderLineId);
    expect(row?.provider).toBe("mock");
    expect(row?.status).toBe("requested");
    expect(row?.fleetId).toBe("motor");

    const history = await getShipmentHistory(db, result.shipmentId);
    expect(history).toHaveLength(1);
    expect(history[0].fromStatus).toBeNull();
    expect(history[0].toStatus).toBe("requested");
  });

  it("never touches order_line — this fase stops at status stored & readable", async () => {
    const { orderLineId } = await seedOrderLine();
    const [before] = await db.select().from(orderLine).where(eq(orderLine.id, orderLineId));

    await createShipmentForOrderLine(
      db,
      {
        orderLineId,
        origin: CONTACT,
        destination: CONTACT,
        weightKg: 1,
        volumeM3: 0.01,
        itemDescription: "Barang",
        itemValue: 100_000n,
      },
      new MockDeliveryProvider(),
    );

    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, orderLineId));
    expect(after.status).toBe(before.status);
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it("lists shipments for an order line, most recent first", async () => {
    const { orderLineId } = await seedOrderLine();
    const provider = new MockDeliveryProvider();

    const first = await createShipmentForOrderLine(
      db,
      { orderLineId, origin: CONTACT, destination: CONTACT, weightKg: 1, volumeM3: 0.01, itemDescription: "A", itemValue: 1n },
      provider,
    );
    const second = await createShipmentForOrderLine(
      db,
      { orderLineId, origin: CONTACT, destination: CONTACT, weightKg: 1, volumeM3: 0.01, itemDescription: "B", itemValue: 1n },
      provider,
    );

    const list = await listShipmentsForOrderLine(db, orderLineId);
    expect(list.map((s) => s.id)).toEqual([second.shipmentId, first.shipmentId]);
  });
});

describe("handleDeliveryWebhook — idempotent by (provider, synthesised event id) (review C4)", () => {
  /** A shipment booked through Biteship (not mock), so its raw-status webhooks map for real. */
  async function seedShipment() {
    const { orderLineId } = await seedOrderLine();
    const provider = new BiteshipProvider({
      apiKey: "biteship_test.fake",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ success: true, id: `bts-${Date.now()}-${Math.random()}`, status: "confirmed" }), {
          status: 200,
        })) as unknown as typeof fetch,
    });
    const created = await createShipmentForOrderLine(
      db,
      { orderLineId, origin: CONTACT, destination: CONTACT, weightKg: 1, volumeM3: 0.01, itemDescription: "Barang", itemValue: 100_000n },
      provider,
    );
    return { orderLineId, ...created };
  }

  it("Biteship's real webhook has no event id — the key is synthesised from reference+status", async () => {
    const { shipmentId, providerReference } = await seedShipment();
    fixtures.trackWebhookEvent(`${providerReference}:inTransit`);

    const outcome = await handleDeliveryWebhook(db, {
      provider: "biteship",
      providerReference,
      rawStatus: "inTransit",
    });

    expect(outcome).toMatchObject({ status: "updated", shipmentId, internalStatus: "in_transit", changed: true });

    const row = await getShipment(db, shipmentId);
    expect(row?.status).toBe("in_transit");

    const history = await getShipmentHistory(db, shipmentId);
    expect(history.map((h) => h.toStatus)).toEqual(["requested", "in_transit"]);
    expect(history[1].rawProviderStatus).toBe("inTransit");
  });

  it("the exact same delivery repeated 3x is processed exactly once", async () => {
    const { shipmentId, providerReference } = await seedShipment();
    fixtures.trackWebhookEvent(`${providerReference}:delivered`);

    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      outcomes.push(await handleDeliveryWebhook(db, { provider: "biteship", providerReference, rawStatus: "delivered" }));
    }

    expect(outcomes[0]).toMatchObject({ status: "updated", changed: true });
    expect(outcomes[1]).toEqual({ status: "duplicate" });
    expect(outcomes[2]).toEqual({ status: "duplicate" });

    const history = await getShipmentHistory(db, shipmentId);
    expect(history.filter((h) => h.toStatus === "delivered")).toHaveLength(1);
  });

  it("a DIFFERENT raw status mapping to the SAME internal status is a no-op, not a duplicate", async () => {
    const { shipmentId, providerReference } = await seedShipment();
    fixtures.trackWebhookEvent(`${providerReference}:inTransit`);
    fixtures.trackWebhookEvent(`${providerReference}:droppingOff`);

    // Two different Biteship strings, same internal bucket (review: both fold to in_transit).
    const first = await handleDeliveryWebhook(db, { provider: "biteship", providerReference, rawStatus: "inTransit" });
    const second = await handleDeliveryWebhook(db, { provider: "biteship", providerReference, rawStatus: "droppingOff" });

    expect(first).toMatchObject({ changed: true });
    expect(second).toMatchObject({ status: "updated", changed: false }); // not deduped, but no real change

    const history = await getShipmentHistory(db, shipmentId);
    expect(history.filter((h) => h.toStatus === "in_transit")).toHaveLength(1); // only ONE history row
  });

  it("never touches order_line even when the mapped status is 'delivered'", async () => {
    const { orderLineId, providerReference } = await seedShipment();
    fixtures.trackWebhookEvent(`${providerReference}:delivered`);
    const [before] = await db.select().from(orderLine).where(eq(orderLine.id, orderLineId));

    await handleDeliveryWebhook(db, { provider: "biteship", providerReference, rawStatus: "delivered" });

    const [after] = await db.select().from(orderLine).where(eq(orderLine.id, orderLineId));
    expect(after.status).toBe(before.status); // still awaitingConfirmation — Fase 8's job, not this one
  });

  it("rejects a webhook for a reference that was never created", async () => {
    fixtures.trackWebhookEvent("ghost-ref:delivered");
    await expect(
      handleDeliveryWebhook(db, { provider: "biteship", providerReference: "ghost-ref", rawStatus: "delivered" }),
    ).rejects.toThrow(NotFoundError);
  });

  it("marks the webhook_event row processed once handled", async () => {
    const { providerReference } = await seedShipment();
    fixtures.trackWebhookEvent(`${providerReference}:delivered`);

    await handleDeliveryWebhook(db, { provider: "biteship", providerReference, rawStatus: "delivered" });

    const [event] = await db
      .select()
      .from(webhookEvent)
      .where(eq(webhookEvent.providerEventId, `${providerReference}:delivered`));
    expect(event.processedAt).not.toBeNull();
  });
});
