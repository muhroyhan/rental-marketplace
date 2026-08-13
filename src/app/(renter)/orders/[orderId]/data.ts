import "server-only";
import { db } from "@/db/client";
import { getOrderForRenter } from "@/modules/order/queries";
import { listShipmentsForOrderLine, getShipmentHistory } from "@/modules/delivery/service";
import { getDepositSettlementForLine, getDisputeThreadForParty } from "@/modules/dispute/service";
import { getReviewForLine } from "@/modules/dispute/review";
import { getActiveRescheduleRequest } from "@/modules/order/reschedule";
import { fromRangeLiteral } from "@/modules/availability/period";
import type { SerializedLine, SerializedOrder, SerializedShipment } from "./types";

/**
 * Plain server-side data loader — not a Server Action. Called directly from `page.tsx` for
 * the initial SSR render AND from `actions.ts`'s poll target, so the shape sent to the
 * client is built in exactly one place regardless of which caller asked for it.
 *
 * The `server-only` import makes any accidental client-side import of this file (or of
 * `loadOrderDetail` specifically) a build error instead of silently bundling the Postgres
 * driver — the mistake `types.ts` was split out to avoid in the first place.
 */
export async function loadOrderDetail(orderId: string, renterId: string): Promise<SerializedOrder | null> {
  const found = await getOrderForRenter(db, { orderId, renterId });
  if (!found) return null;

  const lines: SerializedLine[] = await Promise.all(
    found.lines.map(async (line) => {
      const shipmentRows = await listShipmentsForOrderLine(db, line.id);
      const shipments: SerializedShipment[] = await Promise.all(
        shipmentRows.map(async (shipment) => ({
          id: shipment.id,
          status: shipment.status,
          providerReference: shipment.providerReference,
          history: (await getShipmentHistory(db, shipment.id)).map((entry) => ({
            toStatus: entry.toStatus,
            createdAt: entry.createdAt.toISOString(),
          })),
        })),
      );

      // Both dispute reads are party-scoped against the SAME `renterId` the order was loaded
      // for, so a line that reached this map is one this renter owns.
      // `getDisputeThreadForParty`/`getDepositSettlementForLine` re-check it anyway via
      // `loadLineForParty` — the same test the write path uses. `getReviewForLine` needs no
      // such check: `review.reviewer_id` for a renter's own review is always this renter, by
      // construction of `createReview`.
      const [disputeThread, reschedule, ownReview] = await Promise.all([
        getDisputeThreadForParty(db, { orderLineId: line.id, userId: renterId }),
        getActiveRescheduleRequest(db, line.id),
        getReviewForLine(db, line.id),
      ]);
      // Only fetched for a RESOLVED dispute (audit U1.13) — an open or withdrawn one has no
      // committed split to show, and `deposit_settlement` has no row for it yet.
      const settlement =
        disputeThread?.state === "resolved"
          ? await getDepositSettlementForLine(db, { orderLineId: line.id, userId: renterId })
          : null;

      return {
        id: line.id,
        itemId: line.itemId,
        itemName: line.itemName,
        itemSlug: line.itemSlug,
        storeId: line.storeId,
        storeName: line.storeName,
        storeSlug: line.storeSlug,
        status: line.status,
        qty: line.qty,
        periodStart: line.period.start.toISOString(),
        periodEnd: line.period.end.toISOString(),
        cancelReason: line.cancelReason,
        disputeWindowEndsAt: line.disputeWindowEndsAt?.toISOString() ?? null,
        rentSubtotal: line.rentSubtotal.toString(),
        renterFee: line.renterFee.toString(),
        depositTotal: line.depositTotal.toString(),
        deliveryFee: line.deliveryFee.toString(),
        capturedTotal: line.capturedTotal.toString(),
        statusHistory: line.statusHistory.map((entry) => ({
          fromStatus: entry.fromStatus,
          toStatus: entry.toStatus,
          reason: entry.reason,
          createdAt: entry.createdAt.toISOString(),
        })),
        shipments,
        dispute: disputeThread
          ? {
              id: disputeThread.id,
              state: disputeThread.state,
              openedByRole: disputeThread.openedByRole,
              reason: disputeThread.reason,
              claimAmount: disputeThread.claimAmount.toString(),
              createdAt: disputeThread.createdAt.toISOString(),
              viewerRole: disputeThread.viewerRole,
              viewerOpenedIt: disputeThread.viewerOpenedIt,
              messages: disputeThread.messages.map((message) => ({
                id: message.id,
                body: message.body,
                senderName: message.senderName,
                senderIsViewer: message.senderIsViewer,
                createdAt: message.createdAt.toISOString(),
              })),
            }
          : null,
        rescheduleRequest: reschedule
          ? {
              id: reschedule.id,
              kind: reschedule.kind,
              state: reschedule.state,
              requestedStart: fromRangeLiteral(reschedule.requestedPeriod).start.toISOString(),
              requestedEnd: fromRangeLiteral(reschedule.requestedPeriod).end.toISOString(),
              priceDelta: reschedule.priceDelta.toString(),
              expiresAt: reschedule.expiresAt.toISOString(),
              createdAt: reschedule.createdAt.toISOString(),
            }
          : null,
        review: ownReview
          ? {
              accuracy: ownReview.accuracy,
              function: ownReview.function,
              communication: ownReview.communication,
              comment: ownReview.comment,
            }
          : null,
        settledAt: line.settledAt?.toISOString() ?? null,
        depositSettlement: settlement
          ? {
              depositToVendor: settlement.depositToVendor.toString(),
              depositToRenter: settlement.depositToRenter.toString(),
              vendorDeduction: settlement.vendorDeduction.toString(),
              unrecoveredVendorClaim: settlement.unrecoveredVendorClaim.toString(),
              unrecoveredRenterClaim: settlement.unrecoveredRenterClaim.toString(),
              note: settlement.note,
              createdAt: settlement.createdAt.toISOString(),
            }
          : null,
      };
    }),
  );

  return {
    id: found.id,
    createdAt: found.createdAt.toISOString(),
    capturedTotal: found.capturedTotal.toString(),
    promoDiscount: found.promoDiscount.toString(),
    aggregateStatus: found.aggregateStatus,
    lines,
  };
}
