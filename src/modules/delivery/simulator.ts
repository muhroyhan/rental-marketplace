import { eq } from "drizzle-orm";
import type { Database } from "@/db/executor";
import { shipment } from "@/db/schema/delivery";
import { NotFoundError, UnauthorizedError } from "@/lib/errors";
import { env } from "@/env";
import { applyShipmentStatus } from "./service";
import type { ShipmentStatus } from "./adapters/types";

/**
 * `/dev/simulator` (plan §12: "halaman /dev/simulator (hanya non-produksi) untuk
 * simulasi callback gateway & status driver"). Guarded here, not just at the route —
 * the route is a thin wrapper (plan §3: parsing + auth + call service, nothing else),
 * so the actual enforcement has to live where it can be unit-tested without a server.
 */
export function assertSimulatorEnabled(nodeEnv: string = env.NODE_ENV): void {
  if (nodeEnv === "production") {
    throw new UnauthorizedError("/dev/simulator dinonaktifkan di production");
  }
}

/**
 * Every internal `ShipmentStatus` is reachable here directly — the simulator sets the
 * TARGET status itself, so there is no provider-specific raw string to map (unlike a real
 * webhook). This is deliberately a different code path from `handleDeliveryWebhook`
 * rather than routing a fake raw string through the Biteship mapper: forcing, say,
 * `picked_up` through `mapBiteshipStatus` would require inventing a fake Biteship string
 * for it, which is exactly the kind of provider-specific leakage this module exists to
 * avoid. Both paths converge on the same `applyShipmentStatus` write, so a simulated
 * transition is written identically to a real one.
 */
export async function simulateShipmentStatus(
  db: Database,
  input: { shipmentId: string; toStatus: ShipmentStatus; now?: Date; nodeEnv?: string },
): Promise<{ changed: boolean }> {
  assertSimulatorEnabled(input.nodeEnv);

  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const [row] = await tx.select({ id: shipment.id }).from(shipment).where(eq(shipment.id, input.shipmentId));
    if (!row) throw new NotFoundError("shipment", input.shipmentId);

    return applyShipmentStatus(tx, {
      shipmentId: input.shipmentId,
      toStatus: input.toStatus,
      rawProviderStatus: null,
      now,
    });
  });
}
