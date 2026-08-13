import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { DEFAULT_FLEETS, findFleet, fitsFleet, selectFleet, type Fleet } from "./policy";

describe("selectFleet — cheapest tier that fits (plan §6)", () => {
  it("suggests motor for a light parcel, van for a heavy one", () => {
    expect(selectFleet(5, 0.05)?.id).toBe("motor");
    expect(selectFleet(500, 3)?.id).toBe("van");
  });

  it("returns null when nothing fits", () => {
    expect(selectFleet(10_000, 50)).toBeNull();
  });

  it("property: a selected fleet always has enough capacity", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2000 }),
        fc.double({ min: 0, max: 10, noNaN: true }),
        (weightKg, volumeM3) => {
          const fleet = selectFleet(weightKg, volumeM3);
          if (fleet) expect(fitsFleet(fleet, weightKg, volumeM3)).toBe(true);
        },
      ),
    );
  });

  it("property: selection never picks a more expensive tier when a cheaper one fits", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2000 }),
        fc.double({ min: 0, max: 10, noNaN: true }),
        (weightKg, volumeM3) => {
          const chosen = selectFleet(weightKg, volumeM3);
          if (!chosen) return;
          const cheaperFitting = DEFAULT_FLEETS.filter(
            (f) => fitsFleet(f, weightKg, volumeM3) && f.baseFee < chosen.baseFee,
          );
          expect(cheaperFitting).toHaveLength(0);
        },
      ),
    );
  });

  it("respects a custom fleet list instead of DEFAULT_FLEETS", () => {
    const fleets: Fleet[] = [
      { id: "drone", name: "Drone", maxWeightKg: 2, maxVolumeM3: 0.005, baseFee: 40_000n },
    ];
    expect(selectFleet(1, 0.001, fleets)?.id).toBe("drone");
    expect(selectFleet(5, 0.001, fleets)).toBeNull();
  });
});

describe("findFleet", () => {
  it("looks up by id, null when absent", () => {
    expect(findFleet("motor")?.name).toBe("Motor");
    expect(findFleet("does-not-exist")).toBeNull();
  });
});

describe("fitsFleet", () => {
  it("property: fits iff both weight and volume are within bounds", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...DEFAULT_FLEETS),
        fc.integer({ min: 0, max: 2000 }),
        fc.double({ min: 0, max: 10, noNaN: true }),
        (fleet, weightKg, volumeM3) => {
          expect(fitsFleet(fleet, weightKg, volumeM3)).toBe(
            weightKg <= fleet.maxWeightKg && volumeM3 <= fleet.maxVolumeM3,
          );
        },
      ),
    );
  });
});
