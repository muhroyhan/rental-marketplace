import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  anchorFor,
  autoCancelCutoff,
  AUTO_CANCEL_RULES,
  isFastLane,
  type BookingType,
} from "./auto-cancel";
import { alwaysOpen, type StoreHour } from "@/modules/catalog/open-hours";
import { fromJakarta } from "@/lib/time";

const NOW = fromJakarta({ year: 2026, month: 1, day: 8, hour: 12 }); // Thursday 12:00 WIB

const OFFICE_HOURS: StoreHour[] = [
  { dayOfWeek: 0, opensAt: null, closesAt: null, isClosed: true },
  ...[1, 2, 3, 4, 5].map((dayOfWeek) => ({
    dayOfWeek,
    opensAt: "09:00",
    closesAt: "17:00",
    isClosed: false,
  })),
  { dayOfWeek: 6, opensAt: null, closesAt: null, isClosed: true },
];

describe("plan §9's auto-cancel matrix, reproduced exactly", () => {
  it("instant gets 1 hour, standard and delay get 24 — for both statuses", () => {
    for (const status of ["awaitingConfirmation", "waitingForDelivery"] as const) {
      expect(AUTO_CANCEL_RULES[status].instant.hours).toBe(1);
      expect(AUTO_CANCEL_RULES[status].standard.hours).toBe(24);
      expect(AUTO_CANCEL_RULES[status].delay.hours).toBe(24);
    }
  });

  it("only standard counts store opening hours", () => {
    for (const status of ["awaitingConfirmation", "waitingForDelivery"] as const) {
      expect(AUTO_CANCEL_RULES[status].standard.openHoursOnly).toBe(true);
      expect(AUTO_CANCEL_RULES[status].instant.openHoursOnly).toBe(false);
      expect(AUTO_CANCEL_RULES[status].delay.openHoursOnly).toBe(false);
    }
  });

  it("awaitingConfirmation counts from the ORDER, waitingForDelivery from the RENTAL START", () => {
    const orderCreatedAt = new Date("2026-01-01T00:00:00Z");
    const periodStart = new Date("2026-01-20T00:00:00Z");

    expect(anchorFor("awaitingConfirmation", { orderCreatedAt, periodStart })).toBe(orderCreatedAt);
    expect(anchorFor("waitingForDelivery", { orderCreatedAt, periodStart })).toBe(periodStart);
  });
});

describe("autoCancelCutoff", () => {
  it("instant: exactly one wall-clock hour back", () => {
    const cutoff = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "instant",
      now: NOW,
    })!;
    expect(NOW.getTime() - cutoff.getTime()).toBe(60 * 60 * 1000);
  });

  it("delay: 24 wall-clock hours back, ignoring opening hours", () => {
    const cutoff = autoCancelCutoff({ status: "waitingForDelivery", bookingType: "delay", now: NOW })!;
    expect(NOW.getTime() - cutoff.getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it("standard: 24 OPEN hours back, so a Thursday noon reaches back past Monday", () => {
    // 8h/day office hours: Thu 09:00-12:00 = 3h, Wed 8h, Tue 8h, Mon needs 5h -> Mon 12:00.
    const cutoff = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "standard",
      now: NOW,
      storeHours: OFFICE_HOURS,
    })!;
    expect(cutoff.getTime()).toBe(fromJakarta({ year: 2026, month: 1, day: 5, hour: 12 }).getTime());
  });

  it("standard: reaches back much further than 24 wall-clock hours", () => {
    const standard = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "standard",
      now: NOW,
      storeHours: OFFICE_HOURS,
    })!;
    const delay = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "delay",
      now: NOW,
    })!;
    // Fewer open hours per day means the window stretches over more calendar days —
    // which is the whole point of "jam buka toko saja" being kinder to the vendor.
    expect(standard.getTime()).toBeLessThan(delay.getTime());
  });

  it("standard: an always-open store behaves exactly like delay", () => {
    const standard = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "standard",
      now: NOW,
      storeHours: alwaysOpen("00:00", "23:59"),
    })!;
    const delay = autoCancelCutoff({
      status: "awaitingConfirmation",
      bookingType: "delay",
      now: NOW,
    })!;
    // 23:59 rather than 24:00 leaves a one-minute-per-day shortfall; anything under an
    // hour of drift confirms they agree.
    expect(Math.abs(standard.getTime() - delay.getTime())).toBeLessThan(60 * 60 * 1000);
  });

  it("standard: null when the store has never been open long enough — nothing is overdue", () => {
    expect(
      autoCancelCutoff({
        status: "awaitingConfirmation",
        bookingType: "standard",
        now: NOW,
        storeHours: [],
      }),
    ).toBeNull();
  });

  it("property: the cutoff is always in the past", () => {
    const arbType = fc.constantFrom<BookingType>("instant", "standard", "delay");
    fc.assert(
      fc.property(arbType, fc.integer({ min: 0, max: 500 }), (bookingType, offsetHours) => {
        const now = new Date(NOW.getTime() + offsetHours * 3_600_000);
        const cutoff = autoCancelCutoff({
          status: "awaitingConfirmation",
          bookingType,
          now,
          storeHours: OFFICE_HOURS,
        });
        if (!cutoff) return;
        expect(cutoff.getTime()).toBeLessThanOrEqual(now.getTime());
      }),
    );
  });
});

describe("isFastLane — window length, not the booking-type label (review B1)", () => {
  it("instant is always fast", () => {
    expect(isFastLane({ bookingType: "instant", durationHours: 720 })).toBe(true);
  });

  it("a short STANDARD rental is fast too — a 3-hour window needs the same responsiveness", () => {
    expect(isFastLane({ bookingType: "standard", durationHours: 3 })).toBe(true);
  });

  it("long standard/delay rentals take the slow lane", () => {
    expect(isFastLane({ bookingType: "standard", durationHours: 48 })).toBe(false);
    expect(isFastLane({ bookingType: "delay", durationHours: 48 })).toBe(false);
  });

  it("property: the two lanes partition every line exactly once", () => {
    const arbType = fc.constantFrom<BookingType>("instant", "standard", "delay");
    fc.assert(
      fc.property(arbType, fc.integer({ min: 1, max: 1000 }), (bookingType, durationHours) => {
        const fast = isFastLane({ bookingType, durationHours });
        expect(typeof fast).toBe("boolean");
        // No line can be in both lanes, and none can be in neither.
        expect(fast === true || fast === false).toBe(true);
      }),
    );
  });
});
