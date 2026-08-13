import { isTerminal, type OrderLineStatus } from "@/modules/order/policy";
import type { ShipmentStatus } from "@/modules/delivery/adapters/types";
import type { SerializedDispute, SerializedDepositSettlement } from "@/components/renthub/dispute-panel";
import type { SerializedRescheduleRequest } from "@/components/renthub/reschedule-panel";
import type { SerializedReview } from "@/components/renthub/review-panel";

/**
 * Pure types + client-safe logic only — no `db` import. `order-detail-view.tsx` (a
 * `"use client"` component) needs these; importing them from `./data.ts` (which pulls in
 * `@/db/client` via `loadOrderDetail`) would leak the Postgres driver into the client
 * bundle. `page.tsx`/`actions.ts` import the server-only loader from `./data.ts` instead.
 */

export type SerializedShipment = {
  id: string;
  status: ShipmentStatus;
  providerReference: string | null;
  history: { toStatus: ShipmentStatus; createdAt: string }[];
};

export type SerializedLine = {
  id: string;
  itemId: string;
  itemName: string;
  itemSlug: string;
  storeId: string;
  storeName: string;
  storeSlug: string;
  status: OrderLineStatus;
  qty: number;
  periodStart: string;
  periodEnd: string;
  cancelReason: string | null;
  disputeWindowEndsAt: string | null;
  rentSubtotal: string;
  renterFee: string;
  depositTotal: string;
  deliveryFee: string;
  capturedTotal: string;
  statusHistory: {
    fromStatus: OrderLineStatus | null;
    toStatus: OrderLineStatus;
    reason: string | null;
    createdAt: string;
  }[];
  shipments: SerializedShipment[];
  /** Audit U1.7 — the claim thread, `null` when this line has never had one. */
  dispute: SerializedDispute | null;
  /**
   * Audit U1.6 — the in-flight reschedule request, `null` when there is none.
   *
   * Read from a SECOND source rather than from the status badge, exactly as decision record
   * 0003 §1 said the UI would have to: the line's own status deliberately does not move
   * while a request is pending, so `status` alone cannot tell a renter they are waiting on
   * the vendor.
   */
  rescheduleRequest: SerializedRescheduleRequest | null;
  /** `null` for "still open to write", not "definitely reviewable" — see `settledAt` below. */
  review: SerializedReview | null;
  /** Audit U1.5 — the anchor the 30-day review window is computed from client-side. */
  settledAt: string | null;
  /** Audit U1.13 — only non-null when `dispute?.state === "resolved"`. */
  depositSettlement: SerializedDepositSettlement | null;
};

export type SerializedOrder = {
  id: string;
  createdAt: string;
  capturedTotal: string;
  promoDiscount: string;
  aggregateStatus: OrderLineStatus;
  lines: SerializedLine[];
};

/**
 * Drives the order detail page's poll interval (UI plan §6/§12: 20s, stops once every line
 * is terminal). Extracted as a plain, directly-testable function rather than left inline in
 * `refetchInterval` — the stopping condition is the one thing worth being sure of separately
 * from React Query's own wiring.
 */
export function allLinesTerminal(order: SerializedOrder): boolean {
  return order.lines.every((line) => isTerminal(line.status));
}
