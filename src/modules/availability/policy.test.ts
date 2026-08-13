import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  allocateSlots,
  availableQty,
  classifyDbError,
  classifyExhaustion,
  computeFreeSlots,
  computeRetryDelayMs,
  isExpiredHold,
  occupiesSlot,
  RETRY_POLICY,
  sortRequestsDeterministically,
  SQLSTATE,
  type ReservationLike,
} from "./policy";
import { periodsOverlap, toRangeLiteral, fromRangeLiteral, type Period } from "./period";

const EPOCH = Date.UTC(2026, 0, 1);
const HOUR = 60 * 60 * 1000;

const arbInstant = fc.integer({ min: 0, max: 24 * 365 }).map((h) => new Date(EPOCH + h * HOUR));

const arbPeriod: fc.Arbitrary<Period> = fc
  .tuple(arbInstant, fc.integer({ min: 1, max: 24 * 30 }))
  .map(([start, hours]) => ({ start, end: new Date(start.getTime() + hours * HOUR) }));

describe("periodsOverlap — half-open [) semantics (review A3)", () => {
  it("property: overlap is symmetric", () => {
    fc.assert(
      fc.property(arbPeriod, arbPeriod, (a, b) => {
        expect(periodsOverlap(a, b)).toBe(periodsOverlap(b, a));
      }),
    );
  });

  it("property: every period overlaps itself", () => {
    fc.assert(
      fc.property(arbPeriod, (p) => {
        expect(periodsOverlap(p, p)).toBe(true);
      }),
    );
  });

  it("property: back-to-back periods never overlap, at any duration", () => {
    fc.assert(
      fc.property(
        arbInstant,
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (start, firstHours, secondHours) => {
          const boundary = new Date(start.getTime() + firstHours * HOUR);
          const first = { start, end: boundary };
          const second = { start: boundary, end: new Date(boundary.getTime() + secondHours * HOUR) };
          expect(periodsOverlap(first, second)).toBe(false);
        },
      ),
    );
  });

  it("property: sharing any interior instant implies overlap", () => {
    fc.assert(
      fc.property(arbPeriod, arbPeriod, (a, b) => {
        const sharesInstant =
          Math.max(a.start.getTime(), b.start.getTime()) <
          Math.min(a.end.getTime(), b.end.getTime());
        expect(periodsOverlap(a, b)).toBe(sharesInstant);
      }),
    );
  });

  it("example: 1 Jan 10:00-12:00 vs 12:00-14:00 is allowed", () => {
    const a = { start: new Date("2026-01-01T10:00:00Z"), end: new Date("2026-01-01T12:00:00Z") };
    const b = { start: new Date("2026-01-01T12:00:00Z"), end: new Date("2026-01-01T14:00:00Z") };
    expect(periodsOverlap(a, b)).toBe(false);
  });

  it("example: partial and full overlap are both caught", () => {
    const base = { start: new Date("2026-01-01T00:00:00Z"), end: new Date("2026-01-05T00:00:00Z") };
    const partial = {
      start: new Date("2026-01-04T00:00:00Z"),
      end: new Date("2026-01-08T00:00:00Z"),
    };
    const enclosed = {
      start: new Date("2026-01-02T00:00:00Z"),
      end: new Date("2026-01-03T00:00:00Z"),
    };
    expect(periodsOverlap(base, partial)).toBe(true);
    expect(periodsOverlap(base, enclosed)).toBe(true);
  });
});

describe("tstzrange literal round-trip", () => {
  it("property: parse(serialise(p)) === p and bounds stay half-open", () => {
    fc.assert(
      fc.property(arbPeriod, (p) => {
        const literal = toRangeLiteral(p);
        expect(literal.startsWith("[")).toBe(true);
        expect(literal.endsWith(")")).toBe(true);
        const parsed = fromRangeLiteral(literal);
        expect(parsed.start.getTime()).toBe(p.start.getTime());
        expect(parsed.end.getTime()).toBe(p.end.getTime());
      }),
    );
  });
});

describe("occupiesSlot / expired holds (review A8)", () => {
  const period = { start: new Date(EPOCH), end: new Date(EPOCH + 48 * HOUR) };
  const now = new Date(EPOCH + 12 * HOUR);

  it("confirmed and blocked always occupy; released never does", () => {
    expect(occupiesSlot({ slotIndex: 0, state: "confirmed", period }, now)).toBe(true);
    expect(occupiesSlot({ slotIndex: 0, state: "blocked", period }, now)).toBe(true);
    expect(occupiesSlot({ slotIndex: 0, state: "released", period }, now)).toBe(false);
  });

  it("property: a hold occupies iff its expiry is still in the future", () => {
    fc.assert(
      fc.property(arbInstant, arbInstant, (expiresAt, instant) => {
        const held: ReservationLike = { slotIndex: 0, state: "hold", period, expiresAt };
        expect(occupiesSlot(held, instant)).toBe(expiresAt.getTime() > instant.getTime());
        expect(isExpiredHold(held, instant)).toBe(expiresAt.getTime() <= instant.getTime());
      }),
    );
  });

  it("a hold with no expiry occupies indefinitely", () => {
    expect(occupiesSlot({ slotIndex: 0, state: "hold", period, expiresAt: null }, now)).toBe(true);
  });
});

describe("computeFreeSlots (review A1 + A11)", () => {
  const period = { start: new Date(EPOCH), end: new Date(EPOCH + 48 * HOUR) };
  const now = new Date(EPOCH);

  it("property: result is always a sorted subset of 0..quantity-1 with no duplicates", () => {
    const arbReservation: fc.Arbitrary<ReservationLike> = fc.record({
      slotIndex: fc.integer({ min: 0, max: 9 }),
      state: fc.constantFrom("hold", "confirmed", "released", "blocked"),
      period: arbPeriod,
      expiresAt: fc.option(arbInstant, { nil: null }),
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 }),
        fc.array(arbReservation, { maxLength: 20 }),
        arbPeriod,
        (quantity, reservations, target) => {
          const free = computeFreeSlots({ quantity, reservations, period: target, now });
          expect(free.length).toBeLessThanOrEqual(quantity);
          expect(new Set(free).size).toBe(free.length);
          expect([...free].sort((a, b) => a - b)).toEqual(free);
          for (const slot of free) {
            expect(slot).toBeGreaterThanOrEqual(0);
            expect(slot).toBeLessThan(quantity);
          }
        },
      ),
    );
  });

  it("property: an occupying overlapping reservation always removes its slot", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), (quantity) => {
        const slot = quantity - 1;
        const free = computeFreeSlots({
          quantity,
          reservations: [{ slotIndex: slot, state: "confirmed", period }],
          period,
          now,
        });
        expect(free).not.toContain(slot);
        expect(free.length).toBe(quantity - 1);
      }),
    );
  });

  it("multi-quantity item serves concurrent renters — the bug A1 fixes", () => {
    const free = computeFreeSlots({
      quantity: 5,
      reservations: [
        { slotIndex: 0, state: "confirmed", period },
        { slotIndex: 1, state: "confirmed", period },
      ],
      period,
      now,
    });
    expect(free).toEqual([2, 3, 4]);
  });

  it("an expired hold does not consume a slot (A8)", () => {
    const expired: ReservationLike = {
      slotIndex: 0,
      state: "hold",
      period,
      expiresAt: new Date(EPOCH - HOUR),
    };
    expect(availableQty({ quantity: 1, reservations: [expired], period, now })).toBe(1);
  });

  it("a blocked reservation consumes a slot for its window only (A11)", () => {
    const maintenance = {
      slotIndex: 0,
      state: "blocked" as const,
      period: { start: new Date(EPOCH), end: new Date(EPOCH + 24 * HOUR) },
    };
    const during = { start: new Date(EPOCH + HOUR), end: new Date(EPOCH + 2 * HOUR) };
    const after = { start: new Date(EPOCH + 48 * HOUR), end: new Date(EPOCH + 50 * HOUR) };

    expect(availableQty({ quantity: 1, reservations: [maintenance], period: during, now })).toBe(0);
    expect(availableQty({ quantity: 1, reservations: [maintenance], period: after, now })).toBe(1);
  });

  it("a non-overlapping reservation leaves availability untouched", () => {
    const other = {
      slotIndex: 0,
      state: "confirmed" as const,
      period: { start: new Date(EPOCH + 100 * HOUR), end: new Date(EPOCH + 200 * HOUR) },
    };
    expect(availableQty({ quantity: 1, reservations: [other], period, now })).toBe(1);
  });
});

describe("allocateSlots — deterministic ordering (review A9)", () => {
  it("property: allocation is ascending, of the requested size, and drawn from the free set", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 50 }), { maxLength: 20 }),
        fc.integer({ min: 1, max: 20 }),
        (freeSlots, qty) => {
          const result = allocateSlots(freeSlots, qty);
          if (freeSlots.length < qty) {
            expect(result).toBeNull();
            return;
          }
          expect(result).not.toBeNull();
          const slots = result!;
          expect(slots.length).toBe(qty);
          expect([...slots].sort((a, b) => a - b)).toEqual(slots);
          for (const slot of slots) expect(freeSlots).toContain(slot);
        },
      ),
    );
  });

  it("property: allocation is order-independent — the lock-ordering guarantee", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 50 }), { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 5 }),
        (freeSlots, qty) => {
          const shuffled = [...freeSlots].reverse();
          expect(allocateSlots(shuffled, qty)).toEqual(allocateSlots(freeSlots, qty));
        },
      ),
    );
  });

  it("rejects non-positive quantities", () => {
    expect(allocateSlots([0, 1, 2], 0)).toBeNull();
    expect(allocateSlots([0, 1, 2], -1)).toBeNull();
  });
});

describe("sortRequestsDeterministically (review A9)", () => {
  it("property: any permutation of the same requests yields the same sequence", () => {
    const arbRequest = fc.record({
      itemId: fc.constantFrom("item-a", "item-b", "item-c", "item-d"),
      qty: fc.integer({ min: 1, max: 3 }),
      period: arbPeriod,
    });

    fc.assert(
      fc.property(fc.array(arbRequest, { maxLength: 10 }), (requests) => {
        const forward = sortRequestsDeterministically(requests).map((r) => [
          r.itemId,
          r.period.start.getTime(),
        ]);
        const backward = sortRequestsDeterministically([...requests].reverse()).map((r) => [
          r.itemId,
          r.period.start.getTime(),
        ]);
        expect(backward).toEqual(forward);
      }),
    );
  });
});

describe("classifyDbError (review A5 + A9 + B1)", () => {
  it("retries only the transient failures", () => {
    expect(classifyDbError({ code: SQLSTATE.SERIALIZATION_FAILURE })).toBe("retry");
    expect(classifyDbError({ code: SQLSTATE.DEADLOCK_DETECTED })).toBe("retry");
  });

  it("treats exclusion and unique violations as terminal conflicts, never retries", () => {
    expect(classifyDbError({ code: SQLSTATE.EXCLUSION_VIOLATION })).toBe("conflict");
    expect(classifyDbError({ code: SQLSTATE.UNIQUE_VIOLATION })).toBe("conflict");
  });

  it("property: any other SQLSTATE propagates untouched", () => {
    fc.assert(
      fc.property(
        fc
          .string({ minLength: 1 })
          .filter((code) => !["40001", "40P01", "23P01", "23505"].includes(code)),
        (code) => {
          expect(classifyDbError({ code })).toBe("rethrow");
        },
      ),
    );
  });

  it("handles non-Postgres errors without throwing", () => {
    expect(classifyDbError(new Error("boom"))).toBe("rethrow");
    expect(classifyDbError(null)).toBe("rethrow");
    expect(classifyDbError(undefined)).toBe("rethrow");
  });
});

describe("computeRetryDelayMs — full jitter (review B1)", () => {
  it("property: delay stays within [0, min(cap, base*2^attempt))", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10 }),
        fc.double({ min: 0, max: 0.999, noNaN: true }),
        (attempt, r) => {
          const delay = computeRetryDelayMs(attempt, () => r);
          const ceiling = Math.min(
            RETRY_POLICY.maxDelayMs,
            RETRY_POLICY.baseDelayMs * 2 ** attempt,
          );
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThanOrEqual(ceiling);
        },
      ),
    );
  });

  it("property: total budget across all attempts stays under 1s of added latency", () => {
    const worstCase = Array.from({ length: RETRY_POLICY.maxAttempts }, (_, attempt) =>
      computeRetryDelayMs(attempt, () => 0.999),
    ).reduce((a, b) => a + b, 0);
    expect(worstCase).toBeLessThan(1000);
  });

  it("jitter actually varies — deterministic backoff would re-collide in lockstep", () => {
    const delays = new Set(
      Array.from({ length: 50 }, () => computeRetryDelayMs(3, Math.random)),
    );
    expect(delays.size).toBeGreaterThan(1);
  });
});

describe("classifyExhaustion (review B3)", () => {
  it("distinguishes a dead end from a lost race", () => {
    expect(classifyExhaustion(0)).toBe("sold_out");
    expect(classifyExhaustion(3)).toBe("lost_race");
  });
});
