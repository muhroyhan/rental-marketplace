"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db/client";
import { requireStoreOwnership } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { confirmOrder, declineOrder, leaveStore, outForDelivery, inspectAndFinish } from "@/modules/order/service";
import {
  createShipmentForOrderLine,
  listShipmentsForOrderLine,
  type CreateShipmentForOrderLineInput,
} from "@/modules/delivery/service";
import { DeliveryProviderError } from "@/modules/delivery/adapters/types";
import { getOrderLineForVendor } from "@/modules/order/queries";
import type { VendorOrderLineDetail } from "@/modules/order/queries";

function revalidateLine(orderLineId: string) {
  revalidatePath(`/vendor/orders/${orderLineId}`);
  revalidatePath("/vendor/orders");
  revalidatePath("/vendor/dashboard");
}

export async function confirmOrderAction(orderLineId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    await confirmOrder(db, { orderLineId, vendorUserId: session.user.id });
    revalidateLine(orderLineId);
  });
}

export async function declineOrderAction(orderLineId: string): Promise<ActionResult<{ refunded: string }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const refunded = await declineOrder(db, { orderLineId, vendorUserId: session.user.id });
    revalidateLine(orderLineId);
    return { refunded: refunded.toString() };
  });
}

export async function leaveStoreAction(orderLineId: string): Promise<ActionResult<void>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    await leaveStore(db, { orderLineId, vendorUserId: session.user.id });
    revalidateLine(orderLineId);
  });
}

export async function inspectAndFinishAction(
  orderLineId: string,
): Promise<ActionResult<{ disputeWindowEndsAt: string }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const result = await inspectAndFinish(db, { orderLineId, vendorUserId: session.user.id });
    revalidateLine(orderLineId);
    return { disputeWindowEndsAt: result.disputeWindowEndsAt.toISOString() };
  });
}

// Origin/destination contacts are best-effort: `store` has no phone/street-address/
// postal-code columns (same flagged gap as the public store profile, UI plan §10), and
// the renter's saved address only survives via `deliveryGroupRef`'s best-effort join.
function buildShipmentInput(
  orderLineId: string,
  line: VendorOrderLineDetail,
): CreateShipmentForOrderLineInput {
  return {
    orderLineId,
    origin: {
      name: line.storeName,
      phone: line.vendorPhone ?? "-",
      address: line.storeDescription ?? `${line.storeCity}, ${line.storeProvince}`,
      postalCode: "00000",
    },
    destination: {
      name: line.renterName,
      phone: line.renterPhone ?? "-",
      address: line.destination?.fullAddress ?? "-",
      postalCode: line.destination?.postalCode ?? "00000",
    },
    weightKg: line.itemWeightKg * line.qty,
    volumeM3: line.itemVolumeM3 * line.qty,
    itemDescription: line.itemName,
    itemValue: line.itemReplacementValue * BigInt(line.qty),
  };
}

/**
 * `DeliveryProviderError` (e.g. "no fleet fits this weight/volume") is a plain `Error`, not
 * an `AppError` — left uncaught, `toActionResult` downgrades it to a generic
 * "Terjadi kesalahan, silakan coba lagi", discarding the one piece of information that
 * actually tells the vendor what to fix. Re-thrown as `ValidationError`, not `ConflictError`:
 * every other `ConflictError` in this module means "status changed under you, reload" (see
 * `order-line-view.tsx`'s `run()`, which special-cases `CONFLICT` into a generic
 * "status berubah, memuat ulang" toast and swallows the real message). This failure is the
 * opposite — a deterministic rejection of the shipment data itself, not a race — so it needs
 * `VALIDATION_ERROR`'s code to actually reach the vendor as text.
 */
async function createShipmentOrExplain(input: CreateShipmentForOrderLineInput) {
  try {
    return await createShipmentForOrderLine(db, input);
  } catch (error) {
    if (error instanceof DeliveryProviderError) throw new ValidationError(error.message);
    throw error;
  }
}

/**
 * Flips the status FIRST, then books the shipment. `outForDelivery` and
 * `createShipmentForOrderLine` are two independently-scoped service calls with no shared
 * transaction (`outForDelivery` is a pure status transition — it never touches the delivery
 * module itself, per its own doc comment), so this ordering is a deliberate trade-off, not
 * an oversight: `outForDelivery`'s guarded UPDATE is atomic and cheap, so doing it first
 * means a double-dispatch (double click, stale tab refetch racing a real dispatch) fails
 * fast on the SECOND caller's guard before it ever reaches the delivery provider — no
 * orphaned shipment booked for a request that was going to be rejected anyway. The
 * alternative (shipment first) was tried and reverted after an integration test caught it
 * creating a second real shipment row on a conflicting retry, which cannot be undone the
 * way an in-process status write can. The residual risk this ordering accepts — the line
 * reaches `outForDelivery` but `createShipmentForOrderLine` then fails (e.g. no fleet fits
 * the weight/volume) — is a deterministic data problem the vendor can retry after fixing
 * the item, not a race: see `retryDispatchAction` below, which is exactly that retry.
 */
export async function dispatchAction(orderLineId: string): Promise<ActionResult<{ shipmentId: string }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const line = await getOrderLineForVendor(db, { orderLineId, vendorUserId: session.user.id });
    if (!line) throw new NotFoundError("orderLine", orderLineId);

    await outForDelivery(db, { orderLineId, vendorUserId: session.user.id });

    const shipment = await createShipmentOrExplain(buildShipmentInput(orderLineId, line));

    revalidateLine(orderLineId);
    return { shipmentId: shipment.shipmentId };
  });
}

/**
 * The recovery path `dispatchAction`'s own comment promises but never implemented: a line
 * that reached `outForDelivery` with no shipment booked (the provider rejected it — too
 * heavy for any fleet, etc.) had no button anywhere in the UI that could ever call
 * `createShipmentForOrderLine` for it again. `dispatchAction` itself can't be reused for
 * this — its `outForDelivery` call requires `from: "waitingForDelivery"`, which this line
 * has already left. Guarded on both the status AND the absence of a shipment row, so this
 * can never double-book once a shipment exists.
 */
export async function retryDispatchAction(orderLineId: string): Promise<ActionResult<{ shipmentId: string }>> {
  return toActionResult(async () => {
    const session = await requireStoreOwnership();
    const line = await getOrderLineForVendor(db, { orderLineId, vendorUserId: session.user.id });
    if (!line) throw new NotFoundError("orderLine", orderLineId);
    if (line.status !== "outForDelivery") {
      throw new ConflictError("Order line tidak dalam status outForDelivery");
    }
    const existing = await listShipmentsForOrderLine(db, orderLineId);
    if (existing.length > 0) {
      throw new ConflictError("Pengiriman untuk order line ini sudah dibuat");
    }

    const shipment = await createShipmentOrExplain(buildShipmentInput(orderLineId, line));

    revalidateLine(orderLineId);
    return { shipmentId: shipment.shipmentId };
  });
}
