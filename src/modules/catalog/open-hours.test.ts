import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  alwaysOpen,
  openHoursBetween,
  openHoursCutoff,
  type StoreHour,
  type StoreHourOverride,
} from "./open-hours";
import { fromJakarta, jakartaDateString } from "@/lib/time";

/** 09:00-17:00 Jakarta on weekdays, closed Sat/Sun — the shape most stores actually use. */
const OFFICE_HOURS: StoreHour[] = [
  { dayOfWeek: 0, opensAt: null, closesAt: null, isClosed: true },
  { dayOfWeek: 1, opensAt: "09:00", closesAt: "17:00", isClosed: false },
  { dayOfWeek: 2, opensAt: "09:00", closesAt: "17:00", isClosed: false },
  { dayOfWeek: 3, opensAt: "09:00", closesAt: "17:00", isClosed: false },
  { dayOfWeek: 4, opensAt: "09:00", closesAt: "17:00", isClosed: false },
  { dayOfWeek: 5, opensAt: "09:00", closesAt: "17:00", isClosed: false },
  { dayOfWeek: 6, opensAt: null, closesAt: null, isClosed: true },
];

/** 2026-01-05 is a Monday. */
const MON = (hour: number, minute = 0) => fromJakarta({ year: 2026, month: 1, day: 5, hour, minute });
const TUE = (hour: number, minute = 0) => fromJakarta({ year: 2026, month: 1, day: 6, hour, minute });
const SAT = (hour: number) => fromJakarta({ year: 2026, month: 1, day: 10, hour });
const NEXT_MON = (hour: number) => fromJakarta({ year: 2026, month: 1, day: 12, hour });

describe("openHoursBetween — plan §9's 'jam buka toko saja'", () => {
  it("counts only the hours inside the window", () => {
    // 08:00 -> 12:00, but the store opens at 09:00 -> 3 open hours.
    expect(openHoursBetween(OFFICE_HOURS, [], MON(8), MON(12))).toBe(3);
  });

  it("clips at closing time", () => {
    expect(openHoursBetween(OFFICE_HOURS, [], MON(15), MON(23))).toBe(2);
  });

  it("accumulates across days, skipping the weekend", () => {
    // Fri 16:00 -> Mon 10:00: 1h Friday + 0 (Sat/Sun closed) + 1h Monday = 2.
    const FRI = fromJakarta({ year: 2026, month: 1, day: 9, hour: 16 });
    expect(openHoursBetween(OFFICE_HOURS, [], FRI, NEXT_MON(10))).toBe(2);
  });

  it("returns 0 for a range entirely outside opening hours", () => {
    expect(openHoursBetween(OFFICE_HOURS, [], SAT(9), SAT(17))).toBe(0);
    expect(openHoursBetween(OFFICE_HOURS, [], MON(18), MON(23))).toBe(0);
  });

  it("a holiday override closes a day that the weekly pattern says is open", () => {
    const overrides: StoreHourOverride[] = [{ date: jakartaDateString(MON(0)), isClosed: true }];
    expect(openHoursBetween(OFFICE_HOURS, overrides, MON(9), MON(17))).toBe(0);
    // The next working day is unaffected.
    expect(openHoursBetween(OFFICE_HOURS, overrides, TUE(9), TUE(17))).toBe(8);
  });

  it("treats a weekday with no rule as CLOSED, never as open-all-day", () => {
    // Deliberately conservative: unknown hours must not burn a renter's deadline.
    expect(openHoursBetween([], [], MON(0), MON(23))).toBe(0);
  });

  it("an always-open store counts wall-clock hours", () => {
    expect(openHoursBetween(alwaysOpen("00:00", "23:59"), [], MON(0), MON(10))).toBeCloseTo(10, 5);
  });

  it("property: never negative, and zero whenever the range is empty or inverted", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 200 }), (a, b) => {
        const from = new Date(MON(0).getTime() + a * 3_600_000);
        const to = new Date(MON(0).getTime() + b * 3_600_000);
        const result = openHoursBetween(OFFICE_HOURS, [], from, to);
        expect(result).toBeGreaterThanOrEqual(0);
        if (to.getTime() <= from.getTime()) expect(result).toBe(0);
      }),
    );
  });

  it("property: monotonic — extending the range never reduces the count", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 150 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        (startOffset, span, extra) => {
          const from = new Date(MON(0).getTime() + startOffset * 3_600_000);
          const to = new Date(from.getTime() + span * 3_600_000);
          const later = new Date(to.getTime() + extra * 3_600_000);
          expect(openHoursBetween(OFFICE_HOURS, [], from, later)).toBeGreaterThanOrEqual(
            openHoursBetween(OFFICE_HOURS, [], from, to),
          );
        },
      ),
    );
  });

  it("property: additive — splitting a range at any point preserves the total", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        (span, splitAt) => {
          const from = MON(0);
          const to = new Date(from.getTime() + span * 3_600_000);
          const mid = new Date(from.getTime() + Math.min(splitAt, span) * 3_600_000);
          const whole = openHoursBetween(OFFICE_HOURS, [], from, to);
          const parts =
            openHoursBetween(OFFICE_HOURS, [], from, mid) + openHoursBetween(OFFICE_HOURS, [], mid, to);
          expect(parts).toBeCloseTo(whole, 6);
        },
      ),
    );
  });

  it("property: can never exceed the wall-clock hours of the range", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 300 }), (span) => {
        const from = MON(0);
        const to = new Date(from.getTime() + span * 3_600_000);
        expect(openHoursBetween(OFFICE_HOURS, [], from, to)).toBeLessThanOrEqual(span + 1e-9);
      }),
    );
  });
});

describe("openHoursCutoff — inverse of openHoursBetween, for SQL-expressible deadlines", () => {
  it("finds the instant 3 open-hours before a mid-day reference", () => {
    // From Monday 15:00, 3 open hours back is Monday 12:00.
    expect(openHoursCutoff(OFFICE_HOURS, [], MON(15), 3)?.getTime()).toBe(MON(12).getTime());
  });

  it("walks back across a closed weekend", () => {
    // From Monday 10:00: 1h back is Monday 09:00; the rest comes from Friday.
    const cutoff = openHoursCutoff(OFFICE_HOURS, [], NEXT_MON(10), 3)!;
    const FRI = fromJakarta({ year: 2026, month: 1, day: 9, hour: 15 });
    expect(cutoff.getTime()).toBe(FRI.getTime());
  });

  it("returns null when the store has not been open that long at all", () => {
    expect(openHoursCutoff([], [], MON(12), 24)).toBeNull();
  });

  it("property: the cutoff it returns really does measure the requested open hours", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 0, max: 200 }), (target, offset) => {
        const reference = new Date(NEXT_MON(10).getTime() + offset * 3_600_000);
        const cutoff = openHoursCutoff(OFFICE_HOURS, [], reference, target);
        if (!cutoff) return;
        expect(openHoursBetween(OFFICE_HOURS, [], cutoff, reference)).toBeCloseTo(target, 6);
      }),
    );
  });

  it("property: cutoff is always at or before the reference instant", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 50 }), (target) => {
        const reference = NEXT_MON(10);
        const cutoff = openHoursCutoff(OFFICE_HOURS, [], reference, target);
        if (!cutoff) return;
        expect(cutoff.getTime()).toBeLessThanOrEqual(reference.getTime());
      }),
    );
  });
});
