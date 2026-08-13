import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { allocateLargestRemainder, splitRupiah } from "./money";

describe("allocateLargestRemainder — the one canonical rounding-split algorithm", () => {
  it("splits an order component between balance and gateway halves (review B2)", () => {
    // 50k balance + 150k gateway funds a 60k deposit component.
    expect(allocateLargestRemainder(60_000n, [50_000n, 150_000n])).toEqual([15_000n, 45_000n]);
  });

  it("property: shares always sum back to EXACTLY the total, for any weights", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 1_000_000_000n }),
        fc.array(fc.bigInt({ min: 0n, max: 1_000_000n }), { minLength: 1, maxLength: 8 }),
        (total, weights) => {
          const shares = allocateLargestRemainder(total, weights);
          expect(shares).toHaveLength(weights.length);
          expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
        },
      ),
    );
  });

  it("property: a zero-weight participant never receives anything", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 1_000_000n }), (total) => {
        const [zero, all] = allocateLargestRemainder(total, [0n, 100n]);
        expect(zero).toBe(0n);
        expect(all).toBe(total);
      }),
    );
  });

  /**
   * This used to assert `[0n, 0n]` — "allocate nothing rather than dividing by zero".
   * That silently dropped `total`, and it was reachable: see the block comment in
   * `allocateLargestRemainder`. A zero-priced cart line plus a `scope: 'delivery'` promo
   * gives `checkout` a non-zero discount with all-zero weights, and the dropped total
   * became an order whose lines all froze `promoDiscount = 0` while the order row kept the
   * real discount — the renter paying full price for a discount they were granted.
   */
  it("all-zero weights split EVENLY rather than dropping the total (no division by zero)", () => {
    expect(allocateLargestRemainder(100_000n, [0n, 0n])).toEqual([50_000n, 50_000n]);
    // Still exact when it does not divide evenly.
    expect(allocateLargestRemainder(100_000n, [0n, 0n, 0n])).toEqual([33_334n, 33_333n, 33_333n]);
    // Degenerate-but-real: one zero-weight line absorbs the whole discount.
    expect(allocateLargestRemainder(15_000n, [0n])).toEqual([15_000n]);
  });

  it("an empty weight list allocates nothing — there is nowhere to put the money", () => {
    expect(allocateLargestRemainder(100_000n, [])).toEqual([]);
    expect(allocateLargestRemainder(0n, [])).toEqual([]);
  });

  it("property: negative totals (refund reversal) still sum exactly", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -1_000_000n, max: 0n }),
        fc.array(fc.bigInt({ min: 1n, max: 1000n }), { minLength: 1, maxLength: 5 }),
        (total, weights) => {
          expect(allocateLargestRemainder(total, weights).reduce((a, b) => a + b, 0n)).toBe(total);
        },
      ),
    );
  });

  it("property: no two EQUAL-weight shares differ by more than 1 rupiah", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000n }),
        fc.integer({ min: 1, max: 30 }),
        (total, parts) => {
          const shares = allocateLargestRemainder(
            total,
            Array.from({ length: parts }, () => 1n),
          );
          const max = shares.reduce((a, b) => (b > a ? b : a));
          const min = shares.reduce((a, b) => (b < a ? b : a));
          expect(max - min).toBeLessThanOrEqual(1n);
        },
      ),
    );
  });
});

describe("splitRupiah — equal-weight wrapper around allocateLargestRemainder (review F1)", () => {
  it("the bug it fixes: 100.000 over 3 lines must not lose a rupiah", () => {
    const shares = splitRupiah(100_000n, 3);
    expect(shares).toEqual([33_334n, 33_333n, 33_333n]);
    expect(shares.reduce((a, b) => a + b, 0n)).toBe(100_000n);
    // What plain BigInt division used to produce:
    expect((100_000n / 3n) * 3n).toBe(99_999n);
  });

  it("divides evenly when it can", () => {
    expect(splitRupiah(90_000n, 3)).toEqual([30_000n, 30_000n, 30_000n]);
  });

  it("is exactly allocateLargestRemainder with all-1 weights — no separate algorithm", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),
        fc.integer({ min: 1, max: 20 }),
        (total, parts) => {
          const viaWrapper = splitRupiah(total, parts);
          const viaPrimitive = allocateLargestRemainder(
            total,
            Array.from({ length: parts }, () => 1n),
          );
          expect(viaWrapper).toEqual(viaPrimitive);
        },
      ),
    );
  });

  it("property: shares always sum back to the total, for any total and part count", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10_000_000_000n }),
        fc.integer({ min: 1, max: 50 }),
        (total, parts) => {
          const shares = splitRupiah(total, parts);
          expect(shares).toHaveLength(parts);
          expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
        },
      ),
    );
  });

  it("property: a negative total (a refund being split) also sums exactly", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -10_000_000n, max: 0n }),
        fc.integer({ min: 1, max: 20 }),
        (total, parts) => {
          expect(splitRupiah(total, parts).reduce((a, b) => a + b, 0n)).toBe(total);
        },
      ),
    );
  });

  it("rejects a non-positive part count", () => {
    expect(() => splitRupiah(100n, 0)).toThrow();
    expect(() => splitRupiah(100n, -1)).toThrow();
  });
});
