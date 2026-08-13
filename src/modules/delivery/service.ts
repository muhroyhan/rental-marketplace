import { and, desc, eq } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { shipment, shipmentStatusHistory } from "@/db/schema/delivery";
import { webhookEvent } from "@/db/schema/payment";
import { NotFoundError } from "@/lib/errors";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { env } from "@/env";
import { BiteshipProvider, mapBiteshipStatus } from "./adapters/biteship";
import { MockDeliveryProvider } from "./adapters/mock";
import {
  canAdvanceShipment,
  type CreateShipmentRequest,
  type DeliveryProvider,
  type ShipmentStatus,
} from "./adapters/types";

/**
 * Mock unless a Biteship key is actually configured (plan §2: "sandbox kalau gratis").
 * A fresh `MockDeliveryProvider` per call is deliberate — its in-memory map is only ever
 * meant to answer for the request that just created it (createShipment then read back its
 * own reference within the same call), not to act as an app-wide singleton.
 */
export function getDefaultProvider(): DeliveryProvider {
  if (env.BITESHIP_API_KEY) {
    return new BiteshipProvider({ apiKey: env.BITESHIP_API_KEY, baseUrl: env.BITESHIP_BASE_URL });
  }
  return new MockDeliveryProvider();
}

export type CreateShipmentForOrderLineInput = CreateShipmentRequest & { orderLineId: string };

/**
 * Book a shipment through whichever provider is configured, then persist it. This fase
 * stops here — nothing downstream reads `order_line`, and nothing here writes to it
 * (Fase 8 drives that transition off the status this records).
 */
export async function createShipmentForOrderLine(
  db: Database,
  input: CreateShipmentForOrderLineInput,
  provider: DeliveryProvider = getDefaultProvider(),
): Promise<{ shipmentId: string; providerReference: string; status: ShipmentStatus }> {
  const result = await provider.createShipment(input);

  const [row] = await db
    .insert(shipment)
    .values({
      orderLineId: input.orderLineId,
      provider: provider.name,
      providerReference: result.providerReference,
      fleetId: result.fleetId,
      status: result.status,
    })
    .returning({ id: shipment.id });

  await db.insert(shipmentStatusHistory).values({
    shipmentId: row.id,
    fromStatus: null,
    toStatus: result.status,
    rawProviderStatus: null,
  });

  return { shipmentId: row.id, providerReference: result.providerReference, status: result.status };
}

export type ApplyShipmentStatusResult = {
  changed: boolean;
  /** Set when the write was refused because it would move the shipment backwards. */
  rejected?: "would_regress";
};

/**
 * Apply an already-resolved internal status. Shared by the webhook and the simulator so
 * both go through one write path.
 *
 * Guarded UPDATE + rowcount, never read-then-write (review B2). The old version SELECTed
 * the current status and then UPDATEd unconditionally, so two webhooks landing together
 * could both read `in_transit`, both write, and both log a history row claiming
 * `fromStatus: 'in_transit'` — a lineage that never happened. Naming the expected origin
 * in the WHERE makes Postgres re-check it atomically with the write; the loser gets
 * rowcount 0 and retries against the value it actually lost to.
 *
 * The retry loop is bounded and tiny: a shipment status can only advance, so at most one
 * re-read is ever needed to see the winner's value.
 */
async function applyShipmentStatus(
  tx: Tx,
  input: { shipmentId: string; toStatus: ShipmentStatus; rawProviderStatus: string | null; now: Date },
): Promise<ApplyShipmentStatusResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const [row] = await tx
      .select({ status: shipment.status })
      .from(shipment)
      .where(eq(shipment.id, input.shipmentId));
    if (!row) throw new NotFoundError("shipment", input.shipmentId);

    if (row.status === input.toStatus) return { changed: false };

    // Review B3: a replayed or out-of-order courier callback must not un-deliver a parcel.
    if (!canAdvanceShipment(row.status, input.toStatus)) {
      return { changed: false, rejected: "would_regress" };
    }

    const updated = await tx
      .update(shipment)
      .set({ status: input.toStatus, updatedAt: input.now })
      .where(and(eq(shipment.id, input.shipmentId), eq(shipment.status, row.status)))
      .returning({ id: shipment.id });

    if (updated.length === 0) continue; // Someone else moved it; re-read and re-judge.

    await tx.insert(shipmentStatusHistory).values({
      shipmentId: input.shipmentId,
      fromStatus: row.status,
      toStatus: input.toStatus,
      rawProviderStatus: input.rawProviderStatus,
    });

    return { changed: true };
  }

  return { changed: false, rejected: "would_regress" };
}

export type DeliveryWebhookOutcome =
  | { status: "duplicate" }
  | { status: "updated"; shipmentId: string; internalStatus: ShipmentStatus; changed: boolean };

/**
 * Courier status webhook (plan §10: `/api/webhooks/courier`).
 *
 * Idempotency (review C4): Biteship's own webhook payload carries no event id at all
 * (verified against their docs — `order.status` sends `order_id` + `status` and nothing
 * else usable for dedup). So the key is synthesised as `providerReference:rawStatus`,
 * reusing the SAME `webhook_event` table and unique index Fase 5 built for payment
 * webhooks — the constraint is provider-agnostic already, no schema change needed.
 * Consequence worth naming: this dedupes exact repeats of the identical status for the
 * identical shipment, not a general timestamp/sequence-based ordering — acceptable
 * because courier status transitions are monotonic in practice, but it does mean a
 * courier that legitimately reports the same status twice for two different real-world
 * events would be (harmlessly) treated as one delivery.
 */
export async function handleDeliveryWebhook(
  db: Database,
  input: {
    provider: "biteship" | "mock";
    providerReference: string;
    /** Raw status string from the provider — mapped to our vocabulary before anything else runs. */
    rawStatus: string;
    now?: Date;
  },
): Promise<DeliveryWebhookOutcome> {
  const now = input.now ?? new Date();
  const providerEventId = `${input.providerReference}:${input.rawStatus}`;

  try {
    await db.insert(webhookEvent).values({
      provider: input.provider,
      providerEventId,
      payload: input.rawStatus,
    });
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) return { status: "duplicate" };
    throw error;
  }

  const internalStatus =
    input.provider === "biteship" ? mapBiteshipStatus(input.rawStatus) : (input.rawStatus as ShipmentStatus);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: shipment.id })
      .from(shipment)
      .where(and(eq(shipment.provider, input.provider), eq(shipment.providerReference, input.providerReference)));
    if (!row) throw new NotFoundError("shipment (provider reference)", input.providerReference);

    const { changed } = await applyShipmentStatus(tx, {
      shipmentId: row.id,
      toStatus: internalStatus,
      rawProviderStatus: input.rawStatus,
      now,
    });

    await tx
      .update(webhookEvent)
      .set({ processedAt: now })
      .where(and(eq(webhookEvent.provider, input.provider), eq(webhookEvent.providerEventId, providerEventId)));

    return { status: "updated" as const, shipmentId: row.id, internalStatus, changed };
  });
}

export async function getShipment(executor: Executor, shipmentId: string) {
  const [row] = await executor.select().from(shipment).where(eq(shipment.id, shipmentId));
  return row ?? null;
}

export async function listShipmentsForOrderLine(executor: Executor, orderLineId: string) {
  return executor
    .select()
    .from(shipment)
    .where(eq(shipment.orderLineId, orderLineId))
    .orderBy(desc(shipment.createdAt));
}

export async function getShipmentHistory(executor: Executor, shipmentId: string) {
  return executor
    .select()
    .from(shipmentStatusHistory)
    .where(eq(shipmentStatusHistory.shipmentId, shipmentId))
    .orderBy(shipmentStatusHistory.createdAt);
}

export { applyShipmentStatus };
