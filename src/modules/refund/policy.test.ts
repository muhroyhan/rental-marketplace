import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  assertOrderRefundWithinCaptured,
  assertRefundWithinCaptured,
  capturedTotal,
  clampRefund,
  computeRefund,
  DEFAULT_POLICIES,
  OverRefundError,
  refundableBase,
  refundPercentFor,
  remainingRefundable,
  selectRefundTier,
  totalCharged,
  type CancelActor,
  type CapturedAmounts,
} from "./policy";
import { ValidationError } from "@/lib/errors";

const DAY = 24;

const captured: CapturedAmounts = {
  rentSubtotal: 1_000_000n,
  renterFee: 50_000n,
  deliveryFee: 30_000n,
  deposit: 500_000n,
};

const arbActor = fc.constantFrom<CancelActor>("renter", "vendor", "system");
const arbPolicyType = fc.constantFrom(
  "no_cancellation" as const,
  "immediate_14_days" as const,
  "immediate_7_days" as const,
  "last_minute" as const,
);

describe("§7.1 refund matrix", () => {
  it("Immediate 14 Days: 100% / 50% / 0% across the window boundaries", () => {
    const policy = DEFAULT_POLICIES.immediate_14_days;
    const at = (hours: number) =>
      refundPercentFor(policy, {
        hoursBeforeStart: hours,
        vendorConfirmed: true,
        cancelledBy: "renter",
      });

    expect(at(15 * DAY)).toBe(100);
    expect(at(14 * DAY)).toBe(100);
    expect(at(14 * DAY - 1)).toBe(50);
    expect(at(48)).toBe(50);
    expect(at(47)).toBe(0);
    expect(at(0)).toBe(0);
  });

  it("Immediate 7 Days: 100% / 50% / 0% across the window boundaries", () => {
    const policy = DEFAULT_POLICIES.immediate_7_days;
    const at = (hours: number) =>
      refundPercentFor(policy, {
        hoursBeforeStart: hours,
        vendorConfirmed: true,
        cancelledBy: "renter",
      });

    expect(at(7 * DAY)).toBe(100);
    expect(at(7 * DAY - 1)).toBe(50);
    expect(at(24)).toBe(50);
    expect(at(23)).toBe(0);
  });

  it("Last Minute: 100% until the rental starts, 0% after", () => {
    const policy = DEFAULT_POLICIES.last_minute;
    const at = (hours: number) =>
      refundPercentFor(policy, {
        hoursBeforeStart: hours,
        vendorConfirmed: true,
        cancelledBy: "renter",
      });

    expect(at(1)).toBe(100);
    expect(at(0)).toBe(100);
    expect(at(-1)).toBe(0);
  });

  it("No Cancellation: 100% before vendor confirm, 0% after", () => {
    const policy = DEFAULT_POLICIES.no_cancellation;

    expect(
      refundPercentFor(policy, {
        hoursBeforeStart: 100 * DAY,
        vendorConfirmed: false,
        cancelledBy: "renter",
      }),
    ).toBe(100);

    expect(
      refundPercentFor(policy, {
        hoursBeforeStart: 100 * DAY,
        vendorConfirmed: true,
        cancelledBy: "renter",
      }),
    ).toBe(0);
  });

  it("property: the renter never absorbs a vendor or system cancellation", () => {
    fc.assert(
      fc.property(
        arbPolicyType,
        fc.integer({ min: -100, max: 1000 }),
        fc.boolean(),
        fc.constantFrom<CancelActor>("vendor", "system"),
        (type, hours, vendorConfirmed, cancelledBy) => {
          expect(
            refundPercentFor(DEFAULT_POLICIES[type], {
              hoursBeforeStart: hours,
              vendorConfirmed,
              cancelledBy,
            }),
          ).toBe(100);
        },
      ),
    );
  });

  it("property: the refund percentage is monotonic in lead time", () => {
    fc.assert(
      fc.property(
        arbPolicyType,
        fc.integer({ min: -50, max: 900 }),
        fc.integer({ min: 0, max: 200 }),
        (type, hours, extra) => {
          const policy = DEFAULT_POLICIES[type];
          const args = { vendorConfirmed: true, cancelledBy: "renter" as const };
          const earlier = refundPercentFor(policy, { ...args, hoursBeforeStart: hours + extra });
          const later = refundPercentFor(policy, { ...args, hoursBeforeStart: hours });
          expect(earlier).toBeGreaterThanOrEqual(later);
        },
      ),
    );
  });

  it("property: the percentage is always within 0..100", () => {
    fc.assert(
      fc.property(
        arbPolicyType,
        fc.integer({ min: -1000, max: 10_000 }),
        fc.boolean(),
        arbActor,
        (type, hours, vendorConfirmed, cancelledBy) => {
          const percent = refundPercentFor(DEFAULT_POLICIES[type], {
            hoursBeforeStart: hours,
            vendorConfirmed,
            cancelledBy,
          });
          expect(percent).toBeGreaterThanOrEqual(0);
          expect(percent).toBeLessThanOrEqual(100);
        },
      ),
    );
  });

  it("selectRefundTier returns null when nothing applies", () => {
    expect(selectRefundTier([{ minHoursBeforeStart: 24, refundPercent: 50 }], 1)).toBeNull();
  });
});

describe("computeRefund — cross-policy rules", () => {
  it("renter cancelling after vendor confirm forfeits the 5% service fee", () => {
    const refund = computeRefund({
      policy: DEFAULT_POLICIES.immediate_7_days,
      captured,
      cancelledBy: "renter",
      vendorConfirmed: true,
      hoursBeforeStart: 10 * DAY,
    });

    expect(refund.refundPercent).toBe(100);
    expect(refund.rentRefund).toBe(1_000_000n);
    expect(refund.renterFeeRefund).toBe(0n);
    expect(refund.depositRefund).toBe(500_000n);
  });

  it("vendor decline refunds everything including the fee", () => {
    const refund = computeRefund({
      policy: DEFAULT_POLICIES.no_cancellation,
      captured,
      cancelledBy: "vendor",
      vendorConfirmed: true,
      hoursBeforeStart: 1,
    });

    expect(refund.total).toBe(capturedTotal(captured));
    expect(refund.renterFeeRefund).toBe(50_000n);
  });

  it("property: the deposit always comes back in full, whatever else happens", () => {
    fc.assert(
      fc.property(
        arbPolicyType,
        arbActor,
        fc.integer({ min: -100, max: 1000 }),
        fc.boolean(),
        fc.boolean(),
        (type, cancelledBy, hours, vendorConfirmed, courierBooked) => {
          const refund = computeRefund({
            policy: DEFAULT_POLICIES[type],
            captured,
            cancelledBy,
            vendorConfirmed,
            hoursBeforeStart: hours,
            courierBooked,
            courierCancelFee: 10_000n,
          });
          expect(refund.depositRefund).toBe(captured.deposit);
        },
      ),
    );
  });

  it("delivery returns in full only when the courier was never booked", () => {
    const base = {
      policy: DEFAULT_POLICIES.last_minute,
      captured,
      cancelledBy: "renter" as const,
      vendorConfirmed: false,
      hoursBeforeStart: 10,
    };

    expect(computeRefund({ ...base, courierBooked: false }).deliveryRefund).toBe(30_000n);
    expect(
      computeRefund({ ...base, courierBooked: true, courierCancelFee: 12_000n }).deliveryRefund,
    ).toBe(18_000n);
  });

  it("property: the courier cancel fee can never exceed the delivery fee collected", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 5_000_000n }), (cancelFee) => {
        const refund = computeRefund({
          policy: DEFAULT_POLICIES.last_minute,
          captured,
          cancelledBy: "renter",
          vendorConfirmed: false,
          hoursBeforeStart: 10,
          courierBooked: true,
          courierCancelFee: cancelFee,
        });
        expect(refund.deliveryRefund).toBeGreaterThanOrEqual(0n);
        expect(refund.courierCancelFee).toBeLessThanOrEqual(captured.deliveryFee);
      }),
    );
  });

  it("property (E3): a refund never exceeds what was captured — the core invariant", () => {
    const arbCaptured = fc.record({
      rentSubtotal: fc.bigInt({ min: 0n, max: 10_000_000n }),
      renterFee: fc.bigInt({ min: 0n, max: 500_000n }),
      deliveryFee: fc.bigInt({ min: 0n, max: 200_000n }),
      deposit: fc.bigInt({ min: 0n, max: 5_000_000n }),
    });

    fc.assert(
      fc.property(
        arbPolicyType,
        arbActor,
        fc.integer({ min: -200, max: 2000 }),
        fc.boolean(),
        fc.boolean(),
        arbCaptured,
        fc.bigInt({ min: 0n, max: 300_000n }),
        (type, cancelledBy, hours, vendorConfirmed, courierBooked, amounts, cancelFee) => {
          const refund = computeRefund({
            policy: DEFAULT_POLICIES[type],
            captured: amounts,
            cancelledBy,
            vendorConfirmed,
            hoursBeforeStart: hours,
            courierBooked,
            courierCancelFee: cancelFee,
          });
          expect(refund.total).toBeGreaterThanOrEqual(0n);
          expect(refund.total).toBeLessThanOrEqual(capturedTotal(amounts));
        },
      ),
    );
  });
});

describe("E2 — a debt settlement is never refunded", () => {
  const payment = { orderCaptured: 150_000n, debtSettlement: 50_000n };

  it("only the order portion is refundable", () => {
    expect(totalCharged(payment)).toBe(200_000n);
    expect(refundableBase(payment)).toBe(150_000n);
  });

  it("cancelling after settling a debt does not hand the money back", () => {
    // Renter was at -50.000, checked out a 150.000 order, paid 200.000, then cancelled.
    const refund = computeRefund({
      policy: DEFAULT_POLICIES.last_minute,
      captured: {
        rentSubtotal: refundableBase(payment),
        renterFee: 0n,
        deliveryFee: 0n,
        deposit: 0n,
      },
      cancelledBy: "vendor",
      vendorConfirmed: true,
      hoursBeforeStart: 5,
    });

    expect(refund.total).toBe(150_000n);
    expect(refund.total).toBeLessThan(totalCharged(payment));
    // The debt stays settled; the renter is back to zero, not +50.000.
    expect(totalCharged(payment) - refund.total).toBe(payment.debtSettlement);
  });

  it("property: refundable base never includes the debt settlement", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        (orderCaptured, debtSettlement) => {
          const composition = { orderCaptured, debtSettlement };
          expect(refundableBase(composition)).toBe(orderCaptured);
          expect(totalCharged(composition) - refundableBase(composition)).toBe(debtSettlement);
        },
      ),
    );
  });
});

describe("E3 — Σrefund ≤ Σcaptured", () => {
  it("rejects a refund that overshoots what was captured", () => {
    expect(() => assertRefundWithinCaptured("line-1", [], 200_000n, 150_000n)).toThrow(
      OverRefundError,
    );
  });

  it("accounts for prior partial refunds", () => {
    expect(() =>
      assertRefundWithinCaptured("line-1", [100_000n, 40_000n], 20_000n, 150_000n),
    ).toThrow(OverRefundError);

    expect(() =>
      assertRefundWithinCaptured("line-1", [100_000n, 40_000n], 10_000n, 150_000n),
    ).not.toThrow();
  });

  it("rejects a negative refund", () => {
    expect(() => assertRefundWithinCaptured("line-1", [], -1n, 150_000n)).toThrow(ValidationError);
  });

  it("property: any accepted sequence of refunds keeps the running total within captured", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.array(fc.bigInt({ min: 0n, max: 1_000_000n }), { maxLength: 10 }),
        (capturedAmount, requests) => {
          const accepted: bigint[] = [];
          for (const request of requests) {
            try {
              assertRefundWithinCaptured("line", accepted, request, capturedAmount);
              accepted.push(request);
            } catch {
              // rejected — must not be recorded
            }
          }
          const total = accepted.reduce((sum, amount) => sum + amount, 0n);
          expect(total).toBeLessThanOrEqual(capturedAmount);
        },
      ),
    );
  });

  it("property: clampRefund never lets the total exceed captured (bounds C3's credit)", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.array(fc.bigInt({ min: 0n, max: 500_000n }), { maxLength: 6 }),
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        (capturedAmount, priorRaw, requested) => {
          // Keep priors within captured so the fixture is a reachable state.
          const priors: bigint[] = [];
          for (const amount of priorRaw) {
            if (priors.reduce((s, a) => s + a, 0n) + amount <= capturedAmount) priors.push(amount);
          }

          const granted = clampRefund(requested, priors, capturedAmount);
          const total = priors.reduce((s, a) => s + a, 0n) + granted;

          expect(granted).toBeGreaterThanOrEqual(0n);
          expect(granted).toBeLessThanOrEqual(requested);
          expect(total).toBeLessThanOrEqual(capturedAmount);
          expect(granted).toBe(
            requested > remainingRefundable(priors, capturedAmount)
              ? remainingRefundable(priors, capturedAmount)
              : requested,
          );
        },
      ),
    );
  });

  it("C3: a shortened reschedule cannot credit back more than was ever paid", () => {
    // Order: subtotal 200.000 with a frozen 50.000 discount -> 150.000 captured.
    const capturedAmount = 150_000n;
    // Reschedule shrinks the subtotal to 80.000; naive maths would credit 120.000.
    const naiveCredit = 200_000n - 80_000n;

    expect(clampRefund(naiveCredit, [], capturedAmount)).toBe(120_000n);
    // ...and a second credit attempt cannot push the total past what was captured.
    expect(clampRefund(naiveCredit, [120_000n], capturedAmount)).toBe(30_000n);
    expect(clampRefund(naiveCredit, [150_000n], capturedAmount)).toBe(0n);
  });

  it("order-level guard catches a total that per-line checks would miss", () => {
    // Each line is individually fine; together they overshoot the order.
    expect(() => assertOrderRefundWithinCaptured([60_000n, 60_000n], 100_000n)).toThrow(
      OverRefundError,
    );
    expect(() => assertOrderRefundWithinCaptured([40_000n, 60_000n], 100_000n)).not.toThrow();
  });

  it("property: order-level guard is exactly the sum comparison", () => {
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: 0n, max: 1_000_000n }), { maxLength: 8 }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        (lineRefunds, orderCaptured) => {
          const total = lineRefunds.reduce((sum, amount) => sum + amount, 0n);
          if (total > orderCaptured) {
            expect(() => assertOrderRefundWithinCaptured(lineRefunds, orderCaptured)).toThrow(
              OverRefundError,
            );
          } else {
            expect(() =>
              assertOrderRefundWithinCaptured(lineRefunds, orderCaptured),
            ).not.toThrow();
          }
        },
      ),
    );
  });
});
