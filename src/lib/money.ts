import { ValidationError } from "./errors";

/** Money is always an integer amount of Rupiah, stored/passed as bigint. No floats, no decimals. */
export type Rupiah = bigint;

export function rupiah(amount: number | bigint): Rupiah {
  if (typeof amount === "number" && !Number.isInteger(amount)) {
    throw new Error(`Rupiah amount must be an integer, got ${amount}`);
  }
  return BigInt(amount);
}

export function addRupiah(...amounts: Rupiah[]): Rupiah {
  return amounts.reduce((sum, a) => sum + a, 0n);
}

export function subtractRupiah(a: Rupiah, b: Rupiah): Rupiah {
  return a - b;
}

/** Rounds to nearest integer Rupiah, half away from zero (matches manual's `round()` usage for fees). */
export function roundRupiah(amount: number): Rupiah {
  return BigInt(Math.round(amount));
}

export function multiplyRupiah(amount: Rupiah, factor: number): Rupiah {
  return roundRupiah(Number(amount) * factor);
}

export function isNegative(amount: Rupiah): boolean {
  return amount < 0n;
}

/**
 * Distribute `total` across `weights` proportionally, summing back to EXACTLY `total`.
 *
 * The one canonical rounding-split algorithm for the whole codebase — divide by weight,
 * then hand the leftover rupiah out one at a time to the heaviest weights first
 * (largest-remainder). Before this consolidation, three call sites each carried their own
 * copy of this fix: the cart's delivery-fee split (review F1), `captureEntriesForLeg`'s
 * per-field split payment leg (review B2), and `lineRefundEntries`'s per-field refund
 * reversal (Fase 6) — three places money could have been silently lost to plain integer
 * division, and three places to keep in sync by hand. Now there is one.
 *
 * Equal weights degrades to splitting `total` into `weights.length` even shares (what
 * `splitRupiah` used to do standalone): Rp 100.000 over 3 lines gives 33.334+33.333+33.333,
 * never 33.333 x 3 = 99.999.
 */
export function allocateLargestRemainder(total: Rupiah, weights: readonly Rupiah[]): Rupiah[] {
  // Nowhere to put the money. Callers always pass at least one weight; an empty list has
  // no allocation that could sum to a non-zero `total`, so there is nothing to promise.
  if (weights.length === 0) return [];

  /**
   * A NEGATIVE weight is a caller bug, not a distribution to compute (review P2.1).
   *
   * The all-zero case below degrades gracefully because "no information" still has a sane
   * answer. A negative weight does not: with `weights = [250000, -25000]` the total is
   * still positive, so the proportional path runs happily and hands the first participant
   * `total x 250/225` — 111% of the money. That is exactly how a checkout over-credited the
   * vendor by Rp 20.000 and the platform's own revenue account by Rp 3.334, with the
   * ledger's sum-zero trigger satisfied throughout (E3: balance is not bounds).
   *
   * Nothing legitimately splits by a negative share, so refuse loudly instead of returning
   * an allocation that sums correctly and means nothing.
   */
  const negative = weights.findIndex((w) => w < 0n);
  if (negative !== -1) {
    throw new ValidationError(
      `allocateLargestRemainder: bobot negatif di index ${negative} (${weights[negative]})`,
    );
  }

  const weightTotal = weights.reduce((sum, w) => sum + w, 0n);

  /**
   * No usable weight information — every weight is zero (or they cancel out). Proportional
   * allocation is undefined here, but "sums back to EXACTLY `total`" is the one promise
   * this function makes, and the ledger's sum-zero constraint trigger depends on it. So
   * degrade to an EVEN split instead of returning zeros and silently dropping `total`.
   *
   * This is reachable, not theoretical. `item_rental_price.price_per_unit` has no positive
   * constraint (neither `addRentalPriceTier` nor the schema enforces one), so a cart whose
   * every line prices at 0 has all-zero `rentSubtotal` weights — and a `scope: 'delivery'`
   * promo still produces a non-zero discount there, because `promo/policy.eligibleBase`
   * reads delivery fees for that scope, not rent. `order/service.checkout` then splits a
   * non-zero `promoDiscount` across all-zero weights. Returning zeros froze
   * `promo_discount = 0` onto every order line while `order.promo_discount` kept the real
   * figure, so `capturedTotal` never subtracted the discount: the renter paid full price
   * for a discount the order record says they received.
   *
   * The "a zero weight receives nothing" guarantee still holds whenever ANY weight is
   * positive — which is the case that guarantee exists for. When every weight is zero
   * there is no participant left to prefer.
   */
  if (weightTotal <= 0n) {
    return allocateLargestRemainder(
      total,
      weights.map(() => 1n),
    );
  }

  const shares = weights.map((w) => (total * w) / weightTotal);
  let leftover = total - shares.reduce((sum, s) => sum + s, 0n);

  // Hand the rounding remainder to the heaviest weights first, largest-remainder style.
  const order = weights
    .map((w, index) => ({ index, w }))
    .sort((a, b) => (b.w > a.w ? 1 : b.w < a.w ? -1 : 0));

  const step = leftover < 0n ? -1n : 1n;
  for (const { index } of order) {
    if (leftover === 0n) break;
    shares[index] += step;
    leftover -= step;
  }

  return shares;
}

/** Split `total` into `parts` EQUAL shares that sum back to exactly `total` (review F1). */
export function splitRupiah(total: Rupiah, parts: number): Rupiah[] {
  if (!Number.isInteger(parts) || parts <= 0) {
    throw new Error(`parts must be a positive integer, got ${parts}`);
  }
  return allocateLargestRemainder(total, Array.from({ length: parts }, () => 1n));
}

export function formatRupiah(amount: Rupiah): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    maximumFractionDigits: 0,
  }).format(Number(amount));
}
