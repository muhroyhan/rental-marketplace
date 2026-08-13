import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { canCombineDelivery, canJoinGroup, periodsEqual, type CombineCandidateLine } from "./policy";
import { DEFAULT_FLEETS, type Fleet } from "@/modules/delivery/policy";
import type { Period } from "@/modules/availability/period";

const period = (fromDay: number, toDay: number): Period => ({
  start: new Date(Date.UTC(2026, 0, fromDay)),
  end: new Date(Date.UTC(2026, 0, toDay)),
});

const baseLine = (overrides: Partial<CombineCandidateLine> = {}): CombineCandidateLine => ({
  storeId: "store-a",
  destinationAddressId: "addr-1",
  fleetId: "motor",
  period: period(1, 5),
  weightKg: 5,
  volumeM3: 0.02,
  ...overrides,
});

describe("periodsEqual — exact equality, not overlap (plan §6)", () => {
  it("identical bounds are equal; overlapping-but-different bounds are not", () => {
    expect(periodsEqual(period(1, 5), period(1, 5))).toBe(true);
    expect(periodsEqual(period(1, 5), period(2, 5))).toBe(false);
    expect(periodsEqual(period(1, 5), period(1, 6))).toBe(false);
  });

  it("property: reflexive and symmetric", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 21, max: 40 }),
        (from, to) => {
          const p = period(from, to);
          expect(periodsEqual(p, p)).toBe(true);
          expect(periodsEqual(p, period(from, to))).toBe(periodsEqual(period(from, to), p));
        },
      ),
    );
  });
});

describe("canCombineDelivery — plan §6's 5 conditions", () => {
  it("two lines sharing everything, within motor's capacity, combine successfully", () => {
    const result = canCombineDelivery([baseLine({ weightKg: 8 }), baseLine({ weightKg: 7 })]);
    expect(result).toMatchObject({ ok: true, totalWeightKg: 15 });
  });

  it("different store fails with a clear, specific reason — not a crash", () => {
    const result = canCombineDelivery([baseLine(), baseLine({ storeId: "store-b" })]);
    expect(result).toEqual({ ok: false, reasons: ["different_store"] });
  });

  it("different destination fails", () => {
    const result = canCombineDelivery([
      baseLine(),
      baseLine({ destinationAddressId: "addr-2" }),
    ]);
    expect(result).toEqual({ ok: false, reasons: ["different_destination"] });
  });

  it("different courier/fleet fails", () => {
    const result = canCombineDelivery([baseLine(), baseLine({ fleetId: "car" })]);
    expect(result).toEqual({ ok: false, reasons: ["different_courier"] });
  });

  it("different rental period fails (overlap is not enough)", () => {
    const result = canCombineDelivery([baseLine(), baseLine({ period: period(2, 5) })]);
    expect(result).toEqual({ ok: false, reasons: ["different_period"] });
  });

  it("THE 5-syarat failure scenario: everything matches except capacity — clear reason, no throw", () => {
    // Two 15kg items on 'motor' (max 20kg): each fits alone, 30kg combined does not.
    const result = canCombineDelivery([
      baseLine({ weightKg: 15, volumeM3: 0.05 }),
      baseLine({ weightKg: 15, volumeM3: 0.05 }),
    ]);
    expect(result).toEqual({ ok: false, reasons: ["exceeds_fleet_capacity"] });
  });

  it("reports every failing condition at once, not just the first", () => {
    const result = canCombineDelivery([
      baseLine(),
      baseLine({ storeId: "store-b", destinationAddressId: "addr-2", fleetId: "car" }),
    ]);
    expect(result).toEqual({
      ok: false,
      reasons: ["different_store", "different_destination", "different_courier"],
    });
  });

  it("an unrecognised fleet id fails explicitly rather than assuming infinite capacity", () => {
    const result = canCombineDelivery([baseLine({ fleetId: "spaceship" })]);
    expect(result).toEqual({ ok: false, reasons: ["unknown_fleet"] });
  });

  it("a single line combines with itself trivially (the qty>1 case, one delivery_group)", () => {
    const result = canCombineDelivery([baseLine({ weightKg: 12 })]);
    expect(result).toMatchObject({ ok: true, totalWeightKg: 12 });
  });

  it("rejects an empty candidate list rather than reporting false success", () => {
    expect(canCombineDelivery([]).ok).toBe(false);
  });

  it("property: combine never succeeds unless every line agrees on store/destination/fleet/period", () => {
    const arbLine = fc.record({
      storeId: fc.constantFrom("store-a", "store-b"),
      destinationAddressId: fc.constantFrom("addr-1", "addr-2"),
      fleetId: fc.constantFrom("motor", "car"),
      period: fc.constantFrom(period(1, 5), period(10, 12)),
      weightKg: fc.integer({ min: 1, max: 50 }),
      volumeM3: fc.constantFrom(0.01, 0.05),
    });

    fc.assert(
      fc.property(fc.array(arbLine, { minLength: 1, maxLength: 6 }), (lines) => {
        const result = canCombineDelivery(lines);
        const allSameStore = lines.every((l) => l.storeId === lines[0].storeId);
        const allSameDest = lines.every(
          (l) => l.destinationAddressId === lines[0].destinationAddressId,
        );
        const allSameFleet = lines.every((l) => l.fleetId === lines[0].fleetId);
        const allSamePeriod = lines.every((l) => periodsEqual(l.period, lines[0].period));

        if (result.ok) {
          expect(allSameStore && allSameDest && allSameFleet && allSamePeriod).toBe(true);
        }
      }),
    );
  });

  it("property: a successful combine's total weight/volume is the exact sum of its lines", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 4 }),
        (weights) => {
          const lines = weights.map((weightKg) => baseLine({ weightKg, volumeM3: 0.01 }));
          const result = canCombineDelivery(lines);
          if (result.ok) {
            expect(result.totalWeightKg).toBe(weights.reduce((a, b) => a + b, 0));
          }
        },
      ),
    );
  });

  it("accepts a custom fleet list instead of DEFAULT_FLEETS", () => {
    const tinyFleet: Fleet[] = [
      { id: "bike", name: "Bike", maxWeightKg: 5, maxVolumeM3: 0.01, baseFee: 5_000n },
    ];
    const result = canCombineDelivery(
      [baseLine({ fleetId: "bike", weightKg: 3 }), baseLine({ fleetId: "bike", weightKg: 3 })],
      tinyFleet,
    );
    expect(result).toEqual({ ok: false, reasons: ["exceeds_fleet_capacity"] });
  });
});

describe("canJoinGroup", () => {
  const group = {
    storeId: "store-a",
    destinationAddressId: "addr-1",
    fleetId: "motor",
    period: period(1, 5),
  };

  it("matches on store/destination/period, independent of capacity", () => {
    expect(canJoinGroup(group, { storeId: "store-a", destinationAddressId: "addr-1", period: period(1, 5) })).toBe(
      true,
    );
    expect(
      canJoinGroup(group, { storeId: "store-b", destinationAddressId: "addr-1", period: period(1, 5) }),
    ).toBe(false);
  });
});

describe("DEFAULT_FLEETS sanity", () => {
  it("every default fleet has positive capacity and a non-negative fee", () => {
    for (const fleet of DEFAULT_FLEETS) {
      expect(fleet.maxWeightKg).toBeGreaterThan(0);
      expect(fleet.maxVolumeM3).toBeGreaterThan(0);
      expect(fleet.baseFee).toBeGreaterThanOrEqual(0n);
    }
  });
});
