import { describe, it, expect } from "vitest";
import { allLinesTerminal, type SerializedOrder } from "./types";

/** Everything but `lines[].status` is irrelevant to `allLinesTerminal` — filled with placeholders. */
function orderWithStatuses(statuses: string[]): SerializedOrder {
  return {
    id: "order-1",
    createdAt: new Date().toISOString(),
    capturedTotal: "0",
    promoDiscount: "0",
    aggregateStatus: "awaitingConfirmation",
    lines: statuses.map((status, index) => ({
      id: `line-${index}`,
      itemId: "item-1",
      itemName: "Item",
      itemSlug: "item",
      storeId: "store-1",
      storeName: "Store",
      storeSlug: "store",
      status: status as SerializedOrder["lines"][number]["status"],
      qty: 1,
      periodStart: new Date().toISOString(),
      periodEnd: new Date().toISOString(),
      cancelReason: null,
      disputeWindowEndsAt: null,
      rentSubtotal: "0",
      renterFee: "0",
      depositTotal: "0",
      deliveryFee: "0",
      capturedTotal: "0",
      statusHistory: [],
      shipments: [],
      dispute: null,
      rescheduleRequest: null,
      review: null,
      settledAt: null,
      depositSettlement: null,
    })),
  };
}

/**
 * The order detail page's poll (UI plan §6/§12) stops exactly when this returns `true`.
 * Verified against the actual post-cancel state produced by `renterCancel` via a manual
 * E2E run — a real "cancelled" line makes this `true`, matching what was observed.
 */
describe("allLinesTerminal — drives when the order detail poll stops", () => {
  it("false while any line is still active", () => {
    expect(allLinesTerminal(orderWithStatuses(["awaitingConfirmation"]))).toBe(false);
    expect(allLinesTerminal(orderWithStatuses(["completed", "renting"]))).toBe(false);
  });

  it("true once every line has reached a terminal status", () => {
    expect(allLinesTerminal(orderWithStatuses(["cancelled"]))).toBe(true);
    expect(allLinesTerminal(orderWithStatuses(["completed", "declined", "cancelled"]))).toBe(true);
  });

  it("true for an order with no lines (vacuous, but must not poll forever on empty data)", () => {
    expect(allLinesTerminal(orderWithStatuses([]))).toBe(true);
  });
});
