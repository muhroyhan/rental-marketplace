import type { OrderLineStatus } from "@/modules/order/policy";
import type { ShipmentStatus } from "@/modules/delivery/adapters/types";
import type { SerializedDispute, SerializedDepositSettlement } from "@/components/renthub/dispute-panel";
import type { SerializedRescheduleRequest } from "@/components/renthub/reschedule-panel";
import type { SerializedUserReview } from "@/components/renthub/review-panel";

/** Client-safe serialized shape — no `db` import (same split as the renter order detail page, UI plan §12). */

export type VendorShipmentView = {
  id: string;
  status: ShipmentStatus;
  providerReference: string | null;
  history: { toStatus: ShipmentStatus; createdAt: string }[];
};

export type VendorLineDetailView = {
  id: string;
  orderId: string;
  itemName: string;
  itemSlug: string;
  status: OrderLineStatus;
  qty: number;
  periodStart: string;
  periodEnd: string;
  renterName: string;
  renterPhone: string | null;
  capturedTotal: string;
  rentSubtotal: string;
  renterFee: string;
  depositTotal: string;
  deliveryFee: string;
  disputeWindowEndsAt: string | null;
  destination: {
    label: string;
    fullAddress: string;
    city: string;
    province: string;
    postalCode: string;
  } | null;
  statusHistory: {
    fromStatus: OrderLineStatus | null;
    toStatus: OrderLineStatus;
    reason: string | null;
    createdAt: string;
  }[];
  shipments: VendorShipmentView[];
  /** Audit U1.7 — the same thread the renter sees, resolved for the vendor's own role. */
  dispute: SerializedDispute | null;
  /** Audit U1.6 — the request awaiting this vendor's decision, if any. */
  rescheduleRequest: SerializedRescheduleRequest | null;
  /** Audit U1.13 — only non-null when `dispute?.state === "resolved"`. */
  depositSettlement: SerializedDepositSettlement | null;
  /** Audit U1.5 — this vendor's own rating of the renter, if already given. */
  renterReview: SerializedUserReview | null;
  /** Audit U1.5 — the anchor the 30-day review window is computed from client-side. */
  settledAt: string | null;
};
