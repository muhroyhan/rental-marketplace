import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  billingUnits,
  cheapestTier,
  computeLinePricing,
  FEE_RATES,
  freezePricingSnapshot,
  repriceAtFrozenRate,
  selectTier,
  tierUnitPrice,
  type RentalPriceTier,
} from "./policy";
import { ValidationError } from "@/lib/errors";
import type { Period } from "@/modules/availability/period";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = new Date("2026-01-01T00:00:00Z");

const periodOfHours = (hours: number): Period => ({
  start: START,
  end: new Date(START.getTime() + hours * HOUR),
});

/** Daily tiers, the shape the manual's worked example uses. */
const DAILY_TIERS: RentalPriceTier[] = [
  { minDurationHours: 24, maxDurationHours: 72, billingUnitHours: 24, pricePerUnit: 12_000n },
  { minDurationHours: 73, maxDurationHours: 336, billingUnitHours: 24, pricePerUnit: 9_000n },
  { minDurationHours: 337, maxDurationHours: null, billingUnitHours: 24, pricePerUnit: 7_000n },
];

const HOURLY_TIERS: RentalPriceTier[] = [
  { minDurationHours: 1, maxDurationHours: 12, billingUnitHours: 1, pricePerUnit: 50_000n },
];

describe("selectTier — flat, not cumulative (plan §6)", () => {
  it("picks the tier whose range contains the duration", () => {
    expect(selectTier(DAILY_TIERS, 48)?.pricePerUnit).toBe(12_000n);
    expect(selectTier(DAILY_TIERS, 336)?.pricePerUnit).toBe(9_000n);
    expect(selectTier(DAILY_TIERS, 1000)?.pricePerUnit).toBe(7_000n);
  });

  it("returns null when no tier covers the duration", () => {
    expect(selectTier(DAILY_TIERS, 1)).toBeNull();
    expect(selectTier([], 48)).toBeNull();
    expect(() => tierUnitPrice(DAILY_TIERS, 1)).toThrow(ValidationError);
  });

  it("property: a selected tier always contains the requested duration", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), (hours) => {
        const tier = selectTier(DAILY_TIERS, hours);
        if (tier === null) return;
        expect(hours).toBeGreaterThanOrEqual(tier.minDurationHours);
        if (tier.maxDurationHours !== null) {
          expect(hours).toBeLessThanOrEqual(tier.maxDurationHours);
        }
      }),
    );
  });

  it("property: selection ignores the order tiers are listed in", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5000 }), (hours) => {
        const forward = selectTier(DAILY_TIERS, hours);
        const backward = selectTier([...DAILY_TIERS].reverse(), hours);
        expect(backward?.pricePerUnit).toBe(forward?.pricePerUnit);
      }),
    );
  });

  it("cheapestTier drives the item page's default range", () => {
    expect(cheapestTier(DAILY_TIERS)?.pricePerUnit).toBe(7_000n);
    expect(cheapestTier([])).toBeNull();
  });
});

describe("billingUnits", () => {
  it("bills partial units in full and never bills zero", () => {
    expect(billingUnits(336, 24)).toBe(14);
    expect(billingUnits(25, 24)).toBe(2);
    expect(billingUnits(0.5, 1)).toBe(1);
  });

  it("property: units are >= 1 and cover the whole duration", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.constantFrom(1, 2, 12, 24),
        (hours, unitHours) => {
          const units = billingUnits(hours, unitHours);
          expect(units).toBeGreaterThanOrEqual(1);
          expect(units * unitHours).toBeGreaterThanOrEqual(hours);
          expect((units - 1) * unitHours).toBeLessThan(hours);
        },
      ),
    );
  });

  it("rejects a non-positive billing unit", () => {
    expect(() => billingUnits(24, 0)).toThrow(ValidationError);
  });
});

describe("computeLinePricing — plan §6 formulas", () => {
  it("reproduces the manual's example: Rp 9.000 x 14 hari x 1 item = 126.000", () => {
    const pricing = computeLinePricing({
      tiers: DAILY_TIERS,
      period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
      qty: 1,
      deposit: 0n,
      operatorIncluded: false,
    });

    expect(pricing.unitPrice).toBe(9_000n);
    expect(pricing.billingUnits).toBe(14);
    expect(pricing.rentSubtotal).toBe(126_000n);
  });

  it("applies the 5% renter fee and the 10% / 3% vendor fee", () => {
    const base = {
      tiers: DAILY_TIERS,
      period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
      qty: 1,
      deposit: 0n,
    };

    const withoutOperator = computeLinePricing({ ...base, operatorIncluded: false });
    expect(withoutOperator.renterFee).toBe(6_300n); // 5% of 126.000
    expect(withoutOperator.vendorFeeRate).toBe(FEE_RATES.vendorWithoutOperator);
    expect(withoutOperator.vendorFee).toBe(12_600n); // 10%
    expect(withoutOperator.vendorNet).toBe(113_400n);

    const withOperator = computeLinePricing({ ...base, operatorIncluded: true });
    expect(withOperator.vendorFee).toBe(3_780n); // 3%
  });

  it("adds deposit and delivery, subtracts the promo discount", () => {
    const pricing = computeLinePricing({
      tiers: DAILY_TIERS,
      period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
      qty: 2,
      deposit: 100_000n,
      operatorIncluded: false,
      deliveryFee: 25_000n,
      promoDiscount: 50_000n,
    });

    expect(pricing.rentSubtotal).toBe(252_000n);
    expect(pricing.depositTotal).toBe(200_000n);
    // 252.000 + 12.600 fee + 25.000 delivery + 200.000 deposit - 50.000 promo
    expect(pricing.renterTotal).toBe(439_600n);
  });

  it("prices an hourly rental (plan §7.3)", () => {
    const pricing = computeLinePricing({
      tiers: HOURLY_TIERS,
      period: periodOfHours(3),
      qty: 1,
      deposit: 0n,
      operatorIncluded: false,
    });
    expect(pricing.billingUnits).toBe(3);
    expect(pricing.rentSubtotal).toBe(150_000n);
  });

  it("property: renterTotal always equals the sum of its documented parts", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 1, max: 5 }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        (days, qty, deposit, deliveryFee) => {
          const pricing = computeLinePricing({
            tiers: DAILY_TIERS,
            period: { start: START, end: new Date(START.getTime() + days * DAY) },
            qty,
            deposit,
            operatorIncluded: false,
            deliveryFee,
          });

          expect(pricing.renterTotal).toBe(
            pricing.rentSubtotal +
              pricing.renterFee +
              pricing.deliveryFee +
              pricing.depositTotal +
              pricing.taxAmount -
              pricing.promoDiscount,
          );
        },
      ),
    );
  });

  it("property: platformRevenue = renterFee + vendorFee - platform-borne discount", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.bigInt({ min: 0n, max: 100_000n }),
        (days, discount) => {
          const pricing = computeLinePricing({
            tiers: DAILY_TIERS,
            period: { start: START, end: new Date(START.getTime() + days * DAY) },
            qty: 1,
            deposit: 0n,
            operatorIncluded: false,
            promoDiscount: discount,
            promoDiscountBornByPlatform: discount,
          });
          expect(pricing.platformRevenue).toBe(
            pricing.renterFee + pricing.vendorFee - discount,
          );
        },
      ),
    );
  });

  it("property: money stays integral — no fractional rupiah ever escapes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 7 }),
        (days, qty) => {
          const pricing = computeLinePricing({
            tiers: DAILY_TIERS,
            period: { start: START, end: new Date(START.getTime() + days * DAY) },
            qty,
            deposit: 33_333n,
            operatorIncluded: qty % 2 === 0,
          });
          for (const value of [
            pricing.rentSubtotal,
            pricing.renterFee,
            pricing.vendorFee,
            pricing.renterTotal,
            pricing.vendorNet,
            pricing.platformRevenue,
          ]) {
            expect(typeof value).toBe("bigint");
          }
        },
      ),
    );
  });

  it("rejects a non-positive quantity", () => {
    expect(() =>
      computeLinePricing({
        tiers: DAILY_TIERS,
        period: periodOfHours(48),
        qty: 0,
        deposit: 0n,
        operatorIncluded: false,
      }),
    ).toThrow(ValidationError);
  });
});

describe("freezePricingSnapshot — C1", () => {
  const input = {
    tiers: DAILY_TIERS,
    period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
    qty: 1,
    deposit: 50_000n,
    operatorIncluded: false,
    promoCodeId: "promo-1",
    promoDiscount: 20_000n,
    promoDiscountBornByPlatform: 15_000n,
  };

  it("captures the rate, the discount, AND the platform/vendor split", () => {
    const snapshot = freezePricingSnapshot(input);

    expect(snapshot.unitPrice).toBe(9_000n);
    expect(snapshot.promoCodeId).toBe("promo-1");
    expect(snapshot.promoDiscount).toBe(20_000n);
    expect(snapshot.promoDiscountBornByPlatform).toBe(15_000n);
    expect(snapshot.capturedTotal).toBe(snapshot.rentSubtotal + snapshot.renterFee + snapshot.depositTotal - 20_000n);
  });

  it("is frozen — the discount cannot be edited after checkout", () => {
    const snapshot = freezePricingSnapshot(input);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(() => {
      (snapshot as { promoDiscount: bigint }).promoDiscount = 0n;
    }).toThrow();
  });

  it("the discount survives the promo expiring afterwards — the C1 scenario", () => {
    const snapshot = freezePricingSnapshot(input);

    // `auto-update-promo-status` flips the promo to expired while the order waits for
    // vendor confirmation. Nothing recomputes; the snapshot is the source of truth.
    const promoNowExpired = { ...input, promoDiscount: 0n, promoDiscountBornByPlatform: 0n };
    const recomputed = freezePricingSnapshot(promoNowExpired);

    expect(snapshot.promoDiscount).toBe(20_000n);
    expect(recomputed.promoDiscount).toBe(0n);
    expect(snapshot.capturedTotal).not.toBe(recomputed.capturedTotal);
  });

  it("property: capturedTotal always equals what computeLinePricing charged", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 4 }), (days, qty) => {
        const period = { start: START, end: new Date(START.getTime() + days * DAY) };
        const args = {
          tiers: DAILY_TIERS,
          period,
          qty,
          deposit: 10_000n,
          operatorIncluded: false,
        };
        expect(freezePricingSnapshot(args).capturedTotal).toBe(
          computeLinePricing(args).renterTotal,
        );
      }),
    );
  });
});

describe("repriceAtFrozenRate — plan §6 / manual note 06 Jul 2022", () => {
  it("reschedule uses the original rate, not today's tier", () => {
    const snapshot = freezePricingSnapshot({
      tiers: DAILY_TIERS,
      period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
      qty: 1,
      deposit: 0n,
      operatorIncluded: false,
    });

    // Extending to 20 days would normally fall in the cheaper 7.000 tier; it must not.
    const repriced = repriceAtFrozenRate(snapshot, {
      start: START,
      end: new Date(START.getTime() + 20 * DAY),
    });

    expect(repriced.billingUnits).toBe(20);
    expect(repriced.rentSubtotal).toBe(180_000n); // 9.000 x 20, not 7.000 x 20
  });

  it("property: repricing is always unitPrice x units x qty at the frozen rate", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 60 }), fc.integer({ min: 1, max: 5 }), (days, qty) => {
        const snapshot = freezePricingSnapshot({
          tiers: DAILY_TIERS,
          period: { start: START, end: new Date(START.getTime() + 14 * DAY) },
          qty,
          deposit: 0n,
          operatorIncluded: false,
        });
        const repriced = repriceAtFrozenRate(snapshot, {
          start: START,
          end: new Date(START.getTime() + days * DAY),
        });
        expect(repriced.rentSubtotal).toBe(
          snapshot.unitPrice * BigInt(repriced.billingUnits) * BigInt(qty),
        );
      }),
    );
  });
});
