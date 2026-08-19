import { describe, it, expect } from "vitest";
import { guideRegistry, guideSections, listGuideEntriesForPage, listGuideEntriesForRouteGroup } from "./index";

/**
 * The guide registry is the spine every guide component reads from (G1 architecture decision
 * in the master plan) — a broken entry here silently breaks the callout/tour/panel on
 * whatever page references it, with nothing else in the type system to catch it.
 */
describe("guideRegistry", () => {
  const entries = Object.values(guideRegistry);

  it("has at least one entry", () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it("keys the registry by each entry's own id", () => {
    for (const [key, entry] of Object.entries(guideRegistry)) {
      expect(entry.id).toBe(key);
    }
  });

  it("has no duplicate ids", () => {
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("has a non-empty short caption and technical detail for every entry", () => {
    for (const entry of entries) {
      expect(entry.shortCaption.trim().length, `${entry.id} shortCaption`).toBeGreaterThan(0);
      expect(entry.technicalDetail.trim().length, `${entry.id} technicalDetail`).toBeGreaterThan(0);
      expect(entry.title.trim().length, `${entry.id} title`).toBeGreaterThan(0);
    }
  });

  it("has at least one route group per entry", () => {
    for (const entry of entries) {
      expect(entry.routeGroups.length, `${entry.id} routeGroups`).toBeGreaterThan(0);
    }
  });

  it("gives every citation a repo-relative path under src/", () => {
    for (const entry of entries) {
      expect(entry.citations.length, `${entry.id} citations`).toBeGreaterThan(0);
      for (const citation of entry.citations) {
        expect(citation.path, `${entry.id} citation path`).toMatch(/^src\//);
      }
    }
  });

  it("uses an absolute path prefix for every `pages` hint", () => {
    for (const entry of entries) {
      for (const page of entry.pages ?? []) {
        expect(page, `${entry.id} pages`).toMatch(/^\//);
      }
    }
  });

  /**
   * The browse -> cart -> checkout tour (G2) is only as complete as the registry behind it, and
   * nothing else fails if an entry silently disappears — a page just quietly stops explaining
   * itself. Pinning the ids keeps that visible.
   */
  it("covers every guard the cart -> checkout tour walks through", () => {
    const expected = [
      "availability.gist-exclusion",
      "cart.toctou-gap",
      "cart.advisory-lock",
      "cart.delivery-group-combining",
      "cart.delivery-fee-splitting",
      "cart.promo-snapshot",
      "pricing.line-computation",
      "money.largest-remainder",
      "checkout.pricing-freeze",
      "checkout.promo-row-lock",
      "checkout.idempotency",
      "checkout.serializable-lock-order",
    ];
    for (const id of expected) {
      expect(guideRegistry[id], `missing registry entry: ${id}`).toBeDefined();
    }
  });

  it("scopes entries to the pages they explain", () => {
    const cartIds = listGuideEntriesForPage("/cart").map((entry) => entry.id);
    expect(cartIds).toContain("cart.promo-snapshot");
    expect(cartIds).toContain("pricing.line-computation");
    expect(cartIds).not.toContain("checkout.idempotency");

    const checkoutIds = listGuideEntriesForPage("/checkout").map((entry) => entry.id);
    expect(checkoutIds).toContain("checkout.serializable-lock-order");
    expect(checkoutIds).not.toContain("cart.promo-snapshot");

    const itemIds = listGuideEntriesForPage("/items/some-slug").map((entry) => entry.id);
    expect(itemIds).toContain("availability.gist-exclusion");
    expect(itemIds).toContain("cart.toctou-gap");

    const vendorWithdrawalIds = listGuideEntriesForPage("/vendor/withdrawals").map((entry) => entry.id);
    expect(vendorWithdrawalIds).toContain("withdrawal.balance-check-write");
    expect(vendorWithdrawalIds).not.toContain("withdrawal.admin-actor-provenance");

    const adminWithdrawalIds = listGuideEntriesForPage("/admin/withdrawals").map((entry) => entry.id);
    expect(adminWithdrawalIds).toContain("withdrawal.admin-actor-provenance");
    expect(adminWithdrawalIds).toContain("withdrawal.mock-provider-trap");
    expect(adminWithdrawalIds).not.toContain("withdrawal.balance-check-write");
  });

  /**
   * G5's vendor/admin entries extend `listGuideEntriesForRouteGroup`/`listGuideEntriesForPage`
   * to route groups no earlier phase ever populated — a broken entry here silently breaks the
   * callout on whatever vendor/admin page references it. Pinning the ids keeps that visible,
   * same reasoning as G2's cart -> checkout pin above.
   */
  it("covers every guard the vendor/admin surfaces walk through", () => {
    const expected = [
      "order.status-aggregation",
      "order.vendor-confirmed-forfeiture",
      "order.two-phase-settlement",
      "dispute.two-funding-sources",
      "dispute.settles-line-directly",
      "withdrawal.balance-check-write",
      "withdrawal.admin-actor-provenance",
      "withdrawal.mock-provider-trap",
      "identity.last-admin-guard",
      "identity.ban-session-revocation",
    ];
    for (const id of expected) {
      expect(guideRegistry[id], `missing registry entry: ${id}`).toBeDefined();
    }
  });

  /**
   * `withdrawal.mock-provider-trap` explains a background job (`reconcileWithdrawals`), not an
   * on-page control — it deliberately has no `anchor`, so it can only ever surface through the
   * "behind the scenes" panel (G3), never as an inline callout. A stray `anchor` here would
   * mean the entry claims a spot on `/admin/withdrawals` that no actual UI element backs.
   */
  it("leaves background-job entries without an anchor", () => {
    expect(guideRegistry["withdrawal.mock-provider-trap"]?.anchor).toBeUndefined();
  });

  it("keeps every entry inside a known route group", () => {
    const grouped = new Set(
      (["public", "renter", "vendor", "admin"] as const).flatMap((group) =>
        listGuideEntriesForRouteGroup(group).map((entry) => entry.id),
      ),
    );
    expect(grouped.size).toBe(entries.length);
  });

  /**
   * G4 wires `relatedArchPage` into every entry so `GuideEntryDetail`'s "Baca versi lengkap"
   * link (rendered in the callout, the tour bar, and the behind-the-scenes panel) always has
   * somewhere real to send a reader — a missing or mismatched fragment here is a dead link
   * nothing else in the type system would catch.
   */
  it("points relatedArchPage at this entry's own anchor on /how-it-works", () => {
    for (const entry of entries) {
      expect(entry.relatedArchPage, `${entry.id} relatedArchPage`).toBe(`/how-it-works#${entry.id}`);
    }
  });

  /**
   * `guideSections` is what the `/how-it-works` page actually renders — an entry missing from
   * it, or double-booked into two sections, would mean the architecture page silently disagrees
   * with the registry it's supposed to be presenting in full.
   */
  it("covers every registry entry in guideSections exactly once", () => {
    const sectioned = guideSections.flatMap((section) => section.entries.map((entry) => entry.id));
    expect(sectioned.length).toBe(entries.length);
    expect(new Set(sectioned).size).toBe(sectioned.length);
    for (const entry of entries) {
      expect(sectioned, `${entry.id} missing from guideSections`).toContain(entry.id);
    }
  });
});
