import { describe, it, expect } from "vitest";
import { notificationEntityOf, notificationLinkFor } from "./link";

/**
 * Audit U1.20 — the mapping the two inbox pages call to build every notification href.
 * Pure, so the destination of a click is testable without a browser.
 */
describe("notificationLinkFor", () => {
  it("sends an order entity to the renter's order page", () => {
    expect(notificationLinkFor({ type: "order", id: "ord-1" }, "renter")).toBe("/orders/ord-1");
  });

  it("sends an order_line entity to the vendor's line page", () => {
    expect(notificationLinkFor({ type: "order_line", id: "line-1" }, "vendor")).toBe(
      "/vendor/orders/line-1",
    );
  });

  it("refuses to guess when a row reaches the wrong inbox", () => {
    // `/vendor/orders/ord-1` would be a 404 built out of an id for a different table.
    expect(notificationLinkFor({ type: "order", id: "ord-1" }, "vendor")).toBeNull();
    expect(notificationLinkFor({ type: "order_line", id: "line-1" }, "renter")).toBeNull();
  });

  it("routes withdrawals by SCOPE, not by which inbox is reading", () => {
    // The point of splitting the enum: a vendor payout notification is addressed to the
    // requesting user, so it always lands in the renter inbox — and must still link to the
    // vendor page, which is the only one that lists it.
    expect(notificationLinkFor({ type: "withdrawal_vendor", id: "w-1" }, "renter")).toBe(
      "/vendor/withdrawals",
    );
    expect(notificationLinkFor({ type: "withdrawal_vendor", id: "w-1" }, "vendor")).toBe(
      "/vendor/withdrawals",
    );
    expect(notificationLinkFor({ type: "withdrawal_renter", id: "w-1" }, "renter")).toBe(
      "/account/withdrawals",
    );
  });

  it("links nowhere without an entity — the five Fase 8 cron reminders stay plain text", () => {
    expect(notificationLinkFor(null, "renter")).toBeNull();
    expect(notificationLinkFor(null, "vendor")).toBeNull();
  });
});

describe("notificationEntityOf", () => {
  it("requires BOTH columns — a half-populated row links nowhere", () => {
    expect(notificationEntityOf({ entityType: "order", entityId: "ord-1" })).toEqual({
      type: "order",
      id: "ord-1",
    });
    expect(notificationEntityOf({ entityType: null, entityId: "ord-1" })).toBeNull();
    expect(notificationEntityOf({ entityType: "order", entityId: null })).toBeNull();
    expect(notificationEntityOf({ entityType: null, entityId: null })).toBeNull();
  });
});
