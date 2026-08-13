import "server-only";
import { db } from "@/db/client";
import { getOrderLineForVendor } from "@/modules/order/queries";
import { listShipmentsForOrderLine, getShipmentHistory } from "@/modules/delivery/service";
import { getDepositSettlementForLine, getDisputeThreadForParty } from "@/modules/dispute/service";
import { getUserReviewForLine } from "@/modules/dispute/review";
import { getActiveRescheduleRequest } from "@/modules/order/reschedule";
import { fromRangeLiteral } from "@/modules/availability/period";
import type { VendorLineDetailView, VendorShipmentView } from "./types";

/** Server-only loader — `page.tsx` calls this directly; nothing client-side imports it. */
export async function loadVendorLineDetail(
  orderLineId: string,
  vendorUserId: string,
): Promise<VendorLineDetailView | null> {
  const line = await getOrderLineForVendor(db, { orderLineId, vendorUserId });
  if (!line) return null;

  const shipmentRows = await listShipmentsForOrderLine(db, line.id);
  const shipments: VendorShipmentView[] = await Promise.all(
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

  // `getOrderLineForVendor` already refused a line this vendor does not own, and
  // `getDisputeThreadForParty`/`getDepositSettlementForLine` re-apply `loadLineForParty` on
  // top — the same participation test the open/reply paths use, so read and write access
  // cannot drift apart. `getUserReviewForLine` needs no such check: it is keyed on the line,
  // and a line reaching this loader already belongs to this vendor.
  const [disputeThread, reschedule, ownReview] = await Promise.all([
    getDisputeThreadForParty(db, { orderLineId: line.id, userId: vendorUserId }),
    getActiveRescheduleRequest(db, line.id),
    getUserReviewForLine(db, line.id),
  ]);
  const settlement =
    disputeThread?.state === "resolved"
      ? await getDepositSettlementForLine(db, { orderLineId: line.id, userId: vendorUserId })
      : null;

  return {
    id: line.id,
    orderId: line.orderId,
    itemName: line.itemName,
    itemSlug: line.itemSlug,
    status: line.status,
    qty: line.qty,
    periodStart: line.period.start.toISOString(),
    periodEnd: line.period.end.toISOString(),
    renterName: line.renterName,
    renterPhone: line.renterPhone,
    capturedTotal: line.capturedTotal.toString(),
    rentSubtotal: line.rentSubtotal.toString(),
    renterFee: line.renterFee.toString(),
    depositTotal: line.depositTotal.toString(),
    deliveryFee: line.deliveryFee.toString(),
    disputeWindowEndsAt: line.disputeWindowEndsAt?.toISOString() ?? null,
    destination: line.destination,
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
    renterReview: ownReview ? { rating: ownReview.rating, comment: ownReview.comment } : null,
    settledAt: line.settledAt?.toISOString() ?? null,
  };
}
