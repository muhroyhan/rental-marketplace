import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  canTransition,
  captureEntriesForLeg,
  deriveOrderStatus,
  hasVendorConfirmed,
  isTerminal,
  lineObligations,
  lineRefundEntries,
  mergeEntries,
  planFunding,
  type LineObligations,
  type OrderLineStatus,
} from "./policy";
import { computeRefund, DEFAULT_POLICIES, type CancelActor } from "@/modules/refund/policy";
import { IllegalTransitionError } from "@/lib/errors";
import { assertTransition } from "./policy";

describe("planFunding — balance first, remainder to gateway (plan §8 poin 7)", () => {
  it("uses balance up to the total, gateway covers the rest", () => {
    expect(planFunding(200_000n, 50_000n)).toEqual({
      total: 200_000n,
      balancePortion: 50_000n,
      gatewayPortion: 150_000n,
    });
  });

  it("never spends more balance than the order costs", () => {
    expect(planFunding(50_000n, 500_000n)).toEqual({
      total: 50_000n,
      balancePortion: 50_000n,
      gatewayPortion: 0n,
    });
  });

  it("a negative balance contributes nothing — debt and split payment are exclusive", () => {
    expect(planFunding(200_000n, -50_000n)).toEqual({
      total: 200_000n,
      balancePortion: 0n,
      gatewayPortion: 200_000n,
    });
  });

  it("property: the two portions always reconstitute the total, and neither goes negative", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 100_000_000n }),
        fc.bigInt({ min: -10_000_000n, max: 100_000_000n }),
        (total, balance) => {
          const plan = planFunding(total, balance);
          expect(plan.balancePortion + plan.gatewayPortion).toBe(total);
          expect(plan.balancePortion).toBeGreaterThanOrEqual(0n);
          expect(plan.gatewayPortion).toBeGreaterThanOrEqual(0n);
          expect(plan.balancePortion).toBeLessThanOrEqual(total);
        },
      ),
    );
  });
});

describe("order line state machine (plan §9, full table)", () => {
  it("allows the transitions checkout and payment actually drive (Fase 5)", () => {
    expect(canTransition("awaitingPayment", "awaitingConfirmation")).toBe(true);
    expect(canTransition("awaitingPayment", "cancelled")).toBe(true);
  });

  it("rejects jumping straight past payment", () => {
    expect(canTransition("awaitingPayment", "completed")).toBe(false);
    expect(() => assertTransition("awaitingPayment", "renting")).toThrow(IllegalTransitionError);
  });

  it("terminal statuses never move again", () => {
    for (const status of ["completed", "cancelled", "declined"] as const) {
      expect(isTerminal(status)).toBe(true);
      expect(canTransition(status, "awaitingConfirmation")).toBe(false);
    }
  });

  /**
   * Regression: `renterCancel` used to compute this as `status !== "awaitingConfirmation"`,
   * which reads `awaitingPayment`/`pendingVerification` as "vendor confirmed" (they are
   * simply not EQUAL to `awaitingConfirmation`) — forfeiting the renter's 5% service fee
   * (plan §7.1) on a booking the vendor had not even seen. Only `awaitingConfirmation`
   * itself happened to be correct under the old formula.
   */
  it("hasVendorConfirmed is true only for statuses strictly PAST the vendor's decision point", () => {
    const preConfirmation: OrderLineStatus[] = ["awaitingPayment", "pendingVerification", "awaitingConfirmation"];
    for (const status of preConfirmation) {
      expect(hasVendorConfirmed(status)).toBe(false);
    }

    const postConfirmation: OrderLineStatus[] = [
      "waitingForDelivery",
      "waitingForPickup",
      "outForDelivery",
      "renting",
      "returned",
      "completed",
    ];
    for (const status of postConfirmation) {
      expect(hasVendorConfirmed(status)).toBe(true);
    }
  });

  it("every legal §9 edge Fase 6 drives is permitted", () => {
    const legalEdges: Array<[string, string]> = [
      ["awaitingConfirmation", "waitingForDelivery"],
      ["awaitingConfirmation", "waitingForPickup"],
      ["awaitingConfirmation", "declined"],
      ["waitingForDelivery", "outForDelivery"],
      ["waitingForDelivery", "cancelled"],
      ["waitingForPickup", "renting"],
      ["waitingForPickup", "cancelled"],
      ["outForDelivery", "renting"],
      ["outForDelivery", "cancelled"],
      ["renting", "returned"],
      ["returned", "completed"],
      ["returned", "disputed"],
      ["disputed", "returned"],
    ];
    for (const [from, to] of legalEdges) {
      expect(canTransition(from as never, to as never)).toBe(true);
    }
  });

  it("rejects every illegal jump a vendor op must never be allowed to make", () => {
    const illegalEdges: Array<[string, string]> = [
      ["waitingForDelivery", "renting"], // must go through outForDelivery
      ["waitingForPickup", "outForDelivery"], // pickup never goes through courier transit
      ["renting", "completed"], // must pass through returned
      ["renting", "cancelled"], // rental already started — no longer a cancellation
      ["outForDelivery", "waitingForDelivery"], // no going backwards
      ["completed", "disputed"], // dispute only opens from returned
      ["declined", "awaitingConfirmation"], // terminal
    ];
    for (const [from, to] of illegalEdges) {
      expect(canTransition(from as never, to as never)).toBe(false);
      expect(() => assertTransition(from as never, to as never)).toThrow(IllegalTransitionError);
    }
  });
});

describe("deriveOrderStatus — aggregate order status, worst-status-wins (UI plan §4/§12)", () => {
  it("a single line's status is the order's status", () => {
    expect(deriveOrderStatus(["renting"])).toBe("renting");
    expect(deriveOrderStatus(["completed"])).toBe("completed");
  });

  it("the least-finished active line wins, regardless of array order", () => {
    expect(deriveOrderStatus(["completed", "disputed"])).toBe("disputed");
    expect(deriveOrderStatus(["disputed", "completed"])).toBe("disputed");
    expect(deriveOrderStatus(["renting", "awaitingConfirmation", "completed"])).toBe(
      "awaitingConfirmation",
    );
  });

  it("follows the full priority order, worst to best", () => {
    const order: OrderLineStatus[] = [
      "disputed",
      "pendingVerification",
      "awaitingConfirmation",
      "awaitingPayment",
      "awaitingReschedulePayment",
      "waitingForDelivery",
      "waitingForPickup",
      "outForDelivery",
      "renting",
      "returned",
      "completed",
    ];
    // Each prefix, read worst-first, must report its own first (worst) element.
    for (let i = 0; i < order.length; i++) {
      expect(deriveOrderStatus(order.slice(i))).toBe(order[i]);
    }
  });

  it("waitingForDelivery and waitingForPickup rank equally — whichever line has one wins over anything later", () => {
    expect(deriveOrderStatus(["waitingForPickup", "outForDelivery"])).toBe("waitingForPickup");
    expect(deriveOrderStatus(["outForDelivery", "waitingForDelivery"])).toBe("waitingForDelivery");
  });

  /**
   * Plan §4: a cancelled/declined line is not "unfinished" — it is ignored, not treated as
   * the worst possible outcome, as long as some OTHER line in the order is still active.
   */
  it("ignores cancelled/declined lines as long as another line is still active", () => {
    expect(deriveOrderStatus(["cancelled", "renting"])).toBe("renting");
    expect(deriveOrderStatus(["declined", "completed"])).toBe("completed");
    expect(deriveOrderStatus(["cancelled", "declined", "awaitingConfirmation"])).toBe(
      "awaitingConfirmation",
    );
  });

  it("reports cancelled only once EVERY line is cancelled or declined", () => {
    expect(deriveOrderStatus(["cancelled", "cancelled"])).toBe("cancelled");
    expect(deriveOrderStatus(["declined", "declined"])).toBe("declined");
    // Mixed with no active line left: cancelled wins (the renter-initiated outcome).
    expect(deriveOrderStatus(["cancelled", "declined"])).toBe("cancelled");
  });
});

describe("lineObligations (plan §7.2)", () => {
  const base = {
    orderLineId: "line-1",
    storeId: "store-1",
    rentSubtotal: 1_000_000n,
    renterFee: 50_000n,
    vendorFee: 100_000n,
    depositTotal: 200_000n,
    deliveryFee: 30_000n,
    promoDiscount: 0n,
    promoDiscountBornByPlatform: 0n,
  };

  it("vendor gets rent minus their fee; platform books both fees", () => {
    const obligations = lineObligations(base);
    expect(obligations.vendorPending).toBe(-900_000n);
    expect(obligations.depositHeld).toBe(-200_000n);
    expect(obligations.courierPayable).toBe(-30_000n);
    expect(obligations.platformRevenue).toBe(-150_000n);
  });

  it("a vendor-borne discount is deducted from what we owe the vendor", () => {
    const obligations = lineObligations({
      ...base,
      promoDiscount: 100_000n,
      promoDiscountBornByPlatform: 40_000n,
    });
    // 60.000 borne by the vendor.
    expect(obligations.vendorPending).toBe(-840_000n);
    expect(obligations.promoExpense).toBe(40_000n);
  });

  it("property: obligations always sum to exactly -capturedTotal", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        fc.bigInt({ min: 0n, max: 200_000n }),
        (rentSubtotal, renterFee, vendorFee, depositTotal, deliveryFee) => {
          const obligations = lineObligations({
            ...base,
            rentSubtotal,
            renterFee,
            vendorFee,
            depositTotal,
            deliveryFee,
          });
          const capturedTotal = rentSubtotal + renterFee + deliveryFee + depositTotal;
          const sum =
            obligations.vendorPending +
            obligations.depositHeld +
            obligations.courierPayable +
            obligations.platformRevenue +
            obligations.promoExpense;
          expect(sum).toBe(-capturedTotal);
        },
      ),
    );
  });
});

describe("captureEntriesForLeg — split payment legs each balance (review B2)", () => {
  const obligations: LineObligations[] = [
    {
      orderLineId: "line-1",
      storeId: "store-1",
      vendorPending: -900_000n,
      depositHeld: -200_000n,
      courierPayable: -30_000n,
      platformRevenue: -150_000n,
      promoExpense: 0n,
    },
  ];

  it("a single-source capture balances to zero", () => {
    const entries = captureEntriesForLeg({
      fundingAccount: "platform_cash",
      legAmount: 1_280_000n,
      captureTotal: 1_280_000n,
      obligations,
    });
    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
  });

  it("both legs of a split payment balance independently", () => {
    const captureTotal = 1_280_000n;
    const balanceLeg = 280_000n;
    const gatewayLeg = 1_000_000n;

    const balanceEntries = captureEntriesForLeg({
      fundingAccount: "renter_balance_reserved",
      fundingScopeId: "renter-1",
      legAmount: balanceLeg,
      captureTotal,
      obligations,
    });
    const gatewayEntries = captureEntriesForLeg({
      fundingAccount: "platform_cash",
      legAmount: gatewayLeg,
      captureTotal,
      obligations,
    });

    expect(balanceEntries.reduce((s, e) => s + e.amount, 0n)).toBe(0n);
    expect(gatewayEntries.reduce((s, e) => s + e.amount, 0n)).toBe(0n);
  });

  it("only the gateway leg touches platform_cash — using balance is not new cash", () => {
    const balanceEntries = captureEntriesForLeg({
      fundingAccount: "renter_balance_reserved",
      fundingScopeId: "renter-1",
      legAmount: 280_000n,
      captureTotal: 1_280_000n,
      obligations,
    });
    expect(balanceEntries.find((e) => e.kind === "platform_cash")).toBeUndefined();
  });

  it("property: any split of any capture leaves BOTH legs summing to zero", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 5_000_000n }),
        fc.bigInt({ min: 1n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        (rent, deposit, delivery, fee) => {
          const captured = rent + deposit + delivery + fee;
          const obs: LineObligations[] = [
            {
              orderLineId: "l",
              storeId: "s",
              vendorPending: -rent,
              depositHeld: -deposit,
              courierPayable: -delivery,
              platformRevenue: -fee,
              promoExpense: 0n,
            },
          ];
          // An awkward split that exercises the per-field rounding accumulation.
          const balanceLeg = captured / 3n;
          const gatewayLeg = captured - balanceLeg;

          for (const [account, amount] of [
            ["renter_balance_reserved", balanceLeg],
            ["platform_cash", gatewayLeg],
          ] as const) {
            if (amount === 0n) continue;
            const entries = captureEntriesForLeg({
              fundingAccount: account,
              legAmount: amount,
              captureTotal: captured,
              obligations: obs,
            });
            expect(entries.reduce((s, e) => s + e.amount, 0n)).toBe(0n);
          }
        },
      ),
    );
  });

  it("property: multi-line orders also balance per leg", () => {
    fc.assert(
      fc.property(
        fc.array(fc.bigInt({ min: 1n, max: 500_000n }), { minLength: 1, maxLength: 5 }),
        (rents) => {
          const obs: LineObligations[] = rents.map((rent, index) => ({
            orderLineId: `line-${index}`,
            storeId: `store-${index}`,
            vendorPending: -rent,
            depositHeld: 0n,
            courierPayable: 0n,
            platformRevenue: 0n,
            promoExpense: 0n,
          }));
          const captured = rents.reduce((a, b) => a + b, 0n);
          const balanceLeg = captured / 2n;

          const entries = captureEntriesForLeg({
            fundingAccount: "renter_balance_reserved",
            legAmount: balanceLeg,
            captureTotal: captured,
            obligations: obs,
          });
          if (balanceLeg > 0n) {
            expect(entries.reduce((s, e) => s + e.amount, 0n)).toBe(0n);
          }
        },
      ),
    );
  });

  it("a zero leg produces no entries at all", () => {
    expect(
      captureEntriesForLeg({
        fundingAccount: "renter_balance_reserved",
        legAmount: 0n,
        captureTotal: 1_000n,
        obligations,
      }),
    ).toEqual([]);
  });
});

describe("mergeEntries", () => {
  it("collapses repeated accounts and drops zeroes", () => {
    const merged = mergeEntries([
      { kind: "platform_revenue", scopeId: null, amount: 100n },
      { kind: "platform_revenue", scopeId: null, amount: -40n },
      { kind: "deposit_held", scopeId: "line-1", amount: 0n },
      { kind: "deposit_held", scopeId: "line-2", amount: -60n },
    ]);
    expect(merged).toEqual([
      { kind: "platform_revenue", scopeId: null, amount: 60n },
      { kind: "deposit_held", scopeId: "line-2", amount: -60n },
    ]);
  });

  it("property: merging never changes the total", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constantFrom("platform_cash" as const, "platform_revenue" as const),
            scopeId: fc.constantFrom(null, "a", "b"),
            amount: fc.bigInt({ min: -1000n, max: 1000n }),
          }),
          { maxLength: 20 },
        ),
        (entries) => {
          const before = entries.reduce((s, e) => s + e.amount, 0n);
          const after = mergeEntries(entries).reduce((s, e) => s + e.amount, 0n);
          expect(after).toBe(before);
        },
      ),
    );
  });
});

describe("lineRefundEntries — Fase 6 post-capture reversal (plan §7.1)", () => {
  const line = {
    storeId: "store-1",
    orderLineId: "line-1",
    renterId: "renter-1",
    rentSubtotal: 1_000_000n,
    renterFee: 50_000n,
    vendorFee: 100_000n,
    depositTotal: 200_000n,
    deliveryFee: 30_000n,
  };

  function capturedTotal(promoDiscount = 0n): bigint {
    return line.rentSubtotal + line.renterFee + line.deliveryFee + line.depositTotal - promoDiscount;
  }

  function reclaimedOf(entries: ReturnType<typeof lineRefundEntries>): bigint {
    const renterEntry = entries.find((e) => e.kind === "renter_balance");
    return renterEntry ? -renterEntry.amount : 0n;
  }

  it("vendor decline: 100% including every fee, no promo — reclaims exactly capturedTotal", () => {
    const breakdown = computeRefund({
      policy: DEFAULT_POLICIES.no_cancellation,
      captured: {
        rentSubtotal: line.rentSubtotal,
        renterFee: line.renterFee,
        deliveryFee: line.deliveryFee,
        deposit: line.depositTotal,
      },
      cancelledBy: "vendor",
      vendorConfirmed: true,
      hoursBeforeStart: 1,
    });

    const entries = lineRefundEntries({
      ...line,
      promoDiscountBornByPlatform: 0n,
      promoDiscountBornByVendor: 0n,
      capturedTotal: capturedTotal(),
      refund: breakdown,
    });

    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    expect(reclaimedOf(entries)).toBe(capturedTotal());
  });

  it("renter cancel after vendor confirm: rent+deposit+delivery come back, service fee does not", () => {
    const breakdown = computeRefund({
      policy: DEFAULT_POLICIES.last_minute,
      captured: {
        rentSubtotal: line.rentSubtotal,
        renterFee: line.renterFee,
        deliveryFee: line.deliveryFee,
        deposit: line.depositTotal,
      },
      cancelledBy: "renter",
      vendorConfirmed: true,
      hoursBeforeStart: 1,
    });
    expect(breakdown.renterFeeRefund).toBe(0n); // sanity: the rule we're testing is active

    const entries = lineRefundEntries({
      ...line,
      promoDiscountBornByPlatform: 0n,
      promoDiscountBornByVendor: 0n,
      capturedTotal: capturedTotal(),
      refund: breakdown,
    });

    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    expect(reclaimedOf(entries)).toBe(capturedTotal() - line.renterFee);
  });

  it("courier already booked: delivery reversal is reduced by the cancel fee, which stays owed", () => {
    const breakdown = computeRefund({
      policy: DEFAULT_POLICIES.no_cancellation,
      captured: {
        rentSubtotal: line.rentSubtotal,
        renterFee: line.renterFee,
        deliveryFee: line.deliveryFee,
        deposit: line.depositTotal,
      },
      cancelledBy: "vendor",
      vendorConfirmed: true,
      hoursBeforeStart: 1,
      courierBooked: true,
      courierCancelFee: 8_000n,
    });

    const entries = lineRefundEntries({
      ...line,
      promoDiscountBornByPlatform: 0n,
      promoDiscountBornByVendor: 0n,
      capturedTotal: capturedTotal(),
      refund: breakdown,
    });

    const courierEntry = entries.find((e) => e.kind === "courier_payable")!;
    // -30.000 originally owed; only 22.000 clawed back, -8.000 remains owed to the courier.
    expect(courierEntry.amount).toBe(22_000n);
    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    expect(reclaimedOf(entries)).toBe(capturedTotal() - 8_000n);
  });

  it("a partial tier (50%) still returns the full deposit and full delivery (plan §7.1 absolutes)", () => {
    const breakdown = computeRefund({
      policy: DEFAULT_POLICIES.immediate_7_days,
      captured: {
        rentSubtotal: line.rentSubtotal,
        renterFee: line.renterFee,
        deliveryFee: line.deliveryFee,
        deposit: line.depositTotal,
      },
      cancelledBy: "renter",
      vendorConfirmed: false,
      hoursBeforeStart: 30, // between 24h and 7 days -> 50% tier
    });
    expect(breakdown.refundPercent).toBe(50);

    const entries = lineRefundEntries({
      ...line,
      promoDiscountBornByPlatform: 0n,
      promoDiscountBornByVendor: 0n,
      capturedTotal: capturedTotal(),
      refund: breakdown,
    });

    expect(entries.find((e) => e.kind === "deposit_held")!.amount).toBe(line.depositTotal);
    expect(entries.find((e) => e.kind === "courier_payable")!.amount).toBe(line.deliveryFee);
    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
  });

  it("with a promo split between platform and vendor, 100% refund still reclaims exactly capturedTotal", () => {
    const promoDiscount = 100_000n;
    const promoDiscountBornByPlatform = 40_000n;
    const promoDiscountBornByVendor = promoDiscount - promoDiscountBornByPlatform;

    const breakdown = computeRefund({
      policy: DEFAULT_POLICIES.no_cancellation,
      captured: {
        rentSubtotal: line.rentSubtotal,
        renterFee: line.renterFee,
        deliveryFee: line.deliveryFee,
        deposit: line.depositTotal,
      },
      cancelledBy: "system",
      vendorConfirmed: true,
      hoursBeforeStart: 1,
    });

    const entries = lineRefundEntries({
      ...line,
      promoDiscountBornByPlatform,
      promoDiscountBornByVendor,
      capturedTotal: capturedTotal(promoDiscount),
      refund: breakdown,
    });

    expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    expect(reclaimedOf(entries)).toBe(capturedTotal(promoDiscount));
  });

  it("property: entries always sum to zero and never reclaim more than capturedTotal", () => {
    const arbActor = fc.constantFrom<CancelActor>("renter", "vendor", "system");

    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.bigInt({ min: 0n, max: 500_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        fc.bigInt({ min: 0n, max: 200_000n }),
        fc.bigInt({ min: 0n, max: 100_000n }),
        arbActor,
        fc.boolean(),
        fc.integer({ min: -100, max: 1000 }),
        (rentSubtotal, renterFee, vendorFee, depositTotal, deliveryFee, promoDiscount, cancelledBy, vendorConfirmed, hoursBeforeStart) => {
          const clampedDiscount = promoDiscount > rentSubtotal ? rentSubtotal : promoDiscount;
          const promoDiscountBornByPlatform = clampedDiscount / 2n;
          const promoDiscountBornByVendor = clampedDiscount - promoDiscountBornByPlatform;

          const breakdown = computeRefund({
            policy: DEFAULT_POLICIES.immediate_14_days,
            captured: { rentSubtotal, renterFee, deliveryFee, deposit: depositTotal },
            cancelledBy,
            vendorConfirmed,
            hoursBeforeStart,
          });

          const captured = rentSubtotal + renterFee + deliveryFee + depositTotal - clampedDiscount;

          const entries = lineRefundEntries({
            storeId: "s",
            orderLineId: "l",
            renterId: "r",
            rentSubtotal,
            renterFee,
            vendorFee,
            promoDiscountBornByPlatform,
            promoDiscountBornByVendor,
            capturedTotal: captured,
            refund: breakdown,
          });

          expect(entries.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
          expect(reclaimedOf(entries)).toBeLessThanOrEqual(captured);
          expect(reclaimedOf(entries)).toBeGreaterThanOrEqual(0n);
        },
      ),
    );
  });
});
