import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  applyPromo,
  canTransitionUsage,
  cartTransactionValue,
  computeDiscount,
  consumesQuota,
  countConsumingUsages,
  eligibleBase,
  hasQuotaRemaining,
  splitDiscountBearing,
  type PromoCartLine,
  type PromoDefinition,
  type PromoUsageState,
} from "./policy";

const NOW = new Date("2026-06-01T00:00:00Z");

const basePromo: PromoDefinition = {
  id: "promo-1",
  type: "percent",
  scope: "all",
  status: "active",
  value: 20n,
  maxDiscount: null,
  minTransaction: 0n,
  quota: null,
  perUserLimit: null,
  platformBornePercent: 100,
  startsAt: new Date("2026-01-01T00:00:00Z"),
  endsAt: new Date("2026-12-31T00:00:00Z"),
};

const lines: PromoCartLine[] = [
  { storeId: "store-a", categoryId: "cat-a", rentSubtotal: 100_000n, deliveryFee: 15_000n },
  { storeId: "store-b", categoryId: "cat-b", rentSubtotal: 200_000n, deliveryFee: 25_000n },
];

describe("quota accounting (review C2)", () => {
  it("only reserved and consumed count against the quota", () => {
    expect(consumesQuota("reserved")).toBe(true);
    expect(consumesQuota("consumed")).toBe(true);
    expect(consumesQuota("voided")).toBe(false);
  });

  it("property: voided usages always return their slot to the pool", () => {
    const arbState = fc.constantFrom<PromoUsageState>("reserved", "consumed", "voided");

    fc.assert(
      fc.property(fc.array(arbState, { maxLength: 30 }), (states) => {
        const counted = countConsumingUsages(states);
        const voided = states.filter((s) => s === "voided").length;
        expect(counted).toBe(states.length - voided);
        expect(counted).toBeLessThanOrEqual(states.length);
      }),
    );
  });

  it("property: quota is exhausted exactly when consuming count reaches it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 150 }),
        (quota, used) => {
          expect(hasQuotaRemaining(quota, used)).toBe(used < quota);
        },
      ),
    );
  });

  it("a null quota is never exhausted", () => {
    expect(hasQuotaRemaining(null, 1_000_000)).toBe(true);
  });
});

describe("computeDiscount", () => {
  it("percent discounts, capped by maxDiscount", () => {
    expect(computeDiscount(basePromo, 300_000n)).toBe(60_000n);
    expect(computeDiscount({ ...basePromo, maxDiscount: 25_000n }, 300_000n)).toBe(25_000n);
  });

  it("fixed discounts never exceed the base", () => {
    const fixed = { ...basePromo, type: "fixed" as const, value: 500_000n };
    expect(computeDiscount(fixed, 300_000n)).toBe(300_000n);
  });

  it("property: discount is always within [0, base]", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 100n }),
        fc.constantFrom("percent" as const, "fixed" as const),
        fc.option(fc.bigInt({ min: 0n, max: 1_000_000n }), { nil: null }),
        (base, value, type, maxDiscount) => {
          const discount = computeDiscount({ ...basePromo, type, value, maxDiscount }, base);
          expect(discount).toBeGreaterThanOrEqual(0n);
          expect(discount).toBeLessThanOrEqual(base);
        },
      ),
    );
  });

  it("property: a percent discount never rounds up in the renter's favour", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10_000_000n }),
        fc.bigInt({ min: 1n, max: 100n }),
        (base, percent) => {
          const discount = computeDiscount({ ...basePromo, value: percent }, base);
          expect(discount * 100n).toBeLessThanOrEqual(base * percent);
        },
      ),
    );
  });
});

describe("splitDiscountBearing (plan §6)", () => {
  it("property: platform + vendor always reconstitute the discount exactly", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.integer({ min: 0, max: 100 }),
        (discount, percent) => {
          const split = splitDiscountBearing(discount, percent);
          expect(split.platform + split.vendor).toBe(discount);
          expect(split.platform).toBeGreaterThanOrEqual(0n);
          expect(split.vendor).toBeGreaterThanOrEqual(0n);
        },
      ),
    );
  });

  it("100% platform-borne leaves the vendor whole", () => {
    expect(splitDiscountBearing(50_000n, 100)).toEqual({ platform: 50_000n, vendor: 0n });
  });
});

describe("eligibleBase — scoping", () => {
  it("scopes to all, a store, a category, or delivery", () => {
    expect(eligibleBase(basePromo, lines)).toBe(300_000n);
    expect(eligibleBase({ ...basePromo, scope: "store", storeIds: ["store-a"] }, lines)).toBe(
      100_000n,
    );
    expect(
      eligibleBase({ ...basePromo, scope: "category", categoryIds: ["cat-b"] }, lines),
    ).toBe(200_000n);
    expect(eligibleBase({ ...basePromo, scope: "delivery" }, lines)).toBe(40_000n);
  });

  it("property: a scoped base never exceeds the unscoped base", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            storeId: fc.constantFrom("store-a", "store-b"),
            categoryId: fc.constantFrom("cat-a", "cat-b"),
            rentSubtotal: fc.bigInt({ min: 0n, max: 1_000_000n }),
            deliveryFee: fc.bigInt({ min: 0n, max: 100_000n }),
          }),
          { maxLength: 8 },
        ),
        (cart) => {
          const all = eligibleBase(basePromo, cart);
          const scoped = eligibleBase(
            { ...basePromo, scope: "store", storeIds: ["store-a"] },
            cart,
          );
          expect(scoped).toBeLessThanOrEqual(all);
          expect(all).toBe(cartTransactionValue(cart));
        },
      ),
    );
  });
});

describe("applyPromo — eligibility gates", () => {
  it("accepts a valid promo and reports the bearing split", () => {
    const result = applyPromo({ promo: basePromo, lines, now: NOW });
    expect(result).toMatchObject({ ok: true, discount: 60_000n, platformBorne: 60_000n });
  });

  it("rejects promos outside their window or status", () => {
    expect(applyPromo({ promo: { ...basePromo, status: "expired" }, lines, now: NOW })).toEqual({
      ok: false,
      reason: "not_active",
    });
    expect(
      applyPromo({ promo: basePromo, lines, now: new Date("2025-01-01T00:00:00Z") }),
    ).toEqual({ ok: false, reason: "not_started" });
    expect(
      applyPromo({ promo: basePromo, lines, now: new Date("2027-01-01T00:00:00Z") }),
    ).toEqual({ ok: false, reason: "expired" });
  });

  it("enforces min transaction, quota, and per-user limit", () => {
    expect(
      applyPromo({ promo: { ...basePromo, minTransaction: 500_000n }, lines, now: NOW }),
    ).toEqual({ ok: false, reason: "below_min_transaction" });

    expect(
      applyPromo({ promo: { ...basePromo, quota: 5 }, lines, now: NOW, consumingCount: 5 }),
    ).toEqual({ ok: false, reason: "quota_exhausted" });

    expect(
      applyPromo({
        promo: { ...basePromo, perUserLimit: 1 },
        lines,
        now: NOW,
        userConsumingCount: 1,
      }),
    ).toEqual({ ok: false, reason: "per_user_limit_reached" });
  });

  it("rejects when no line falls in scope", () => {
    expect(
      applyPromo({
        promo: { ...basePromo, scope: "store", storeIds: ["store-zzz"] },
        lines,
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: "no_eligible_lines" });
  });

  it("property: an accepted discount never exceeds its eligible base", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 100n }),
        fc.constantFrom("percent" as const, "fixed" as const),
        fc.integer({ min: 0, max: 100 }),
        (value, type, platformBornePercent) => {
          const result = applyPromo({
            promo: { ...basePromo, value, type, platformBornePercent },
            lines,
            now: NOW,
          });
          if (!result.ok) return;
          expect(result.discount).toBeLessThanOrEqual(result.eligibleBase);
          expect(result.platformBorne + result.vendorBorne).toBe(result.discount);
        },
      ),
    );
  });
});

describe("usage state machine (review C2)", () => {
  it("reserved may settle either way; terminal states are final", () => {
    expect(canTransitionUsage("reserved", "consumed")).toBe(true);
    expect(canTransitionUsage("reserved", "voided")).toBe(true);
    expect(canTransitionUsage("consumed", "voided")).toBe(false);
    expect(canTransitionUsage("voided", "consumed")).toBe(false);
  });

  it("property: no transition ever leaves a terminal state", () => {
    const states: PromoUsageState[] = ["reserved", "consumed", "voided"];
    fc.assert(
      fc.property(fc.constantFrom(...states), fc.constantFrom(...states), (from, to) => {
        if (from !== "reserved") expect(canTransitionUsage(from, to)).toBe(false);
      }),
    );
  });
});
