import { multiplyRupiah, roundRupiah, type Rupiah } from "@/lib/money";
import { ValidationError } from "@/lib/errors";
import { durationHours, type Period } from "@/modules/availability/period";

/** Plan §6. Configurable so admin can tune them without a redeploy later. */
export const FEE_RATES = {
  renter: 0.05,
  vendorWithOperator: 0.03,
  vendorWithoutOperator: 0.1,
} as const;

export type RentalPriceTier = {
  minDurationHours: number;
  maxDurationHours: number | null;
  billingUnitHours: number;
  pricePerUnit: Rupiah;
};

/**
 * The tier whose duration range contains `hours`.
 *
 * Flat, not cumulative: the whole rental is billed at the matching tier's unit price,
 * which is what reproduces the manual's `Rp 9.000 × 14 hari × 1 = 126.000`. Ties go to
 * the most specific (highest `minDurationHours`) tier.
 */
export function selectTier(
  tiers: readonly RentalPriceTier[],
  hours: number,
): RentalPriceTier | null {
  const matching = tiers.filter(
    (tier) =>
      hours >= tier.minDurationHours &&
      (tier.maxDurationHours === null || hours <= tier.maxDurationHours),
  );
  if (matching.length === 0) return null;

  return matching.reduce((best, tier) =>
    tier.minDurationHours > best.minDurationHours ? tier : best,
  );
}

/** Cheapest tier — drives the default date range shown on the item page (plan §6). */
export function cheapestTier(tiers: readonly RentalPriceTier[]): RentalPriceTier | null {
  if (tiers.length === 0) return null;
  return tiers.reduce((best, tier) => (tier.pricePerUnit < best.pricePerUnit ? tier : best));
}

/** Partial units are billed in full — you cannot rent 1.5 days and pay for 1.5. */
export function billingUnits(hours: number, billingUnitHours: number): number {
  if (billingUnitHours <= 0) throw new ValidationError("billingUnitHours must be positive");
  return Math.max(1, Math.ceil(hours / billingUnitHours));
}

export function tierUnitPrice(tiers: readonly RentalPriceTier[], hours: number): Rupiah {
  const tier = selectTier(tiers, hours);
  if (!tier) throw new ValidationError(`No rental price tier covers ${hours} hours`);
  return tier.pricePerUnit;
}

export type LinePricingInput = {
  tiers: readonly RentalPriceTier[];
  period: Period;
  qty: number;
  deposit: Rupiah;
  operatorIncluded: boolean;
  deliveryFee?: Rupiah;
  /** In-house delivery the vendor performs and therefore gets paid for. */
  inHouseDeliveryFee?: Rupiah;
  /** Frozen discount in absolute rupiah — never a rate (review C1). */
  promoDiscount?: Rupiah;
  /** Share of `promoDiscount` the platform absorbs; the rest is borne by the vendor. */
  promoDiscountBornByPlatform?: Rupiah;
  /** Plan §8 point 8 — out of MVP scope, but the slot exists so nothing has to move later. */
  taxAmount?: Rupiah;
};

export type LinePricing = {
  durationHours: number;
  billingUnits: number;
  unitPrice: Rupiah;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  depositTotal: Rupiah;
  deliveryFee: Rupiah;
  promoDiscount: Rupiah;
  taxAmount: Rupiah;
  renterTotal: Rupiah;
  vendorFeeRate: number;
  vendorFee: Rupiah;
  vendorNet: Rupiah;
  platformRevenue: Rupiah;
};

/** All of plan §6's formulas, as one pure function. */
export function computeLinePricing(input: LinePricingInput): LinePricing {
  if (input.qty <= 0) throw new ValidationError("qty must be positive");

  const hours = durationHours(input.period);
  const tier = selectTier(input.tiers, hours);
  if (!tier) throw new ValidationError(`No rental price tier covers ${hours} hours`);

  const units = billingUnits(hours, tier.billingUnitHours);
  const rentSubtotal = tier.pricePerUnit * BigInt(units) * BigInt(input.qty);

  const renterFee = multiplyRupiah(rentSubtotal, FEE_RATES.renter);
  const depositTotal = input.deposit * BigInt(input.qty);
  const deliveryFee = input.deliveryFee ?? 0n;
  const promoDiscount = input.promoDiscount ?? 0n;
  const taxAmount = input.taxAmount ?? 0n;

  const renterTotal =
    rentSubtotal + renterFee + deliveryFee + depositTotal + taxAmount - promoDiscount;

  const vendorFeeRate = input.operatorIncluded
    ? FEE_RATES.vendorWithOperator
    : FEE_RATES.vendorWithoutOperator;
  const vendorFee = multiplyRupiah(rentSubtotal, vendorFeeRate);
  const vendorNet = rentSubtotal - vendorFee + (input.inHouseDeliveryFee ?? 0n);

  const bornByPlatform = input.promoDiscountBornByPlatform ?? promoDiscount;
  const platformRevenue = renterFee + vendorFee - bornByPlatform;

  return {
    durationHours: hours,
    billingUnits: units,
    unitPrice: tier.pricePerUnit,
    rentSubtotal,
    renterFee,
    depositTotal,
    deliveryFee,
    promoDiscount,
    taxAmount,
    renterTotal,
    vendorFeeRate,
    vendorFee,
    vendorNet,
    platformRevenue,
  };
}

/**
 * Everything an order line must remember so later events cannot change its arithmetic
 * (review C1).
 *
 * Plan §6 already freezes the rental rate so a reschedule reprices at the original tier.
 * The discount has to be frozen for a stronger reason: the ledger recorded the exact
 * rupiah the renter paid at checkout, and `auto-update-promo-status` can expire the promo
 * while the order sits in `awaitingConfirmation` for up to 24 hours. Re-deriving the
 * discount afterwards would make the order and the ledger disagree with no way to
 * reconcile. After checkout the discount is a dead number, not a live reference.
 */
export type PricingSnapshot = Readonly<{
  unitPrice: Rupiah;
  billingUnitHours: number;
  billingUnits: number;
  qty: number;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  depositTotal: Rupiah;
  deliveryFee: Rupiah;
  taxAmount: Rupiah;
  vendorFeeRate: number;
  vendorFee: Rupiah;
  promoCodeId: string | null;
  promoDiscount: Rupiah;
  promoDiscountBornByPlatform: Rupiah;
  /** What the renter was actually charged — the ceiling for every later refund (E3). */
  capturedTotal: Rupiah;
}>;

export function freezePricingSnapshot(
  input: LinePricingInput & { promoCodeId?: string | null },
): PricingSnapshot {
  const pricing = computeLinePricing(input);
  const tier = selectTier(input.tiers, pricing.durationHours)!;

  return Object.freeze({
    unitPrice: pricing.unitPrice,
    billingUnitHours: tier.billingUnitHours,
    billingUnits: pricing.billingUnits,
    qty: input.qty,
    rentSubtotal: pricing.rentSubtotal,
    renterFee: pricing.renterFee,
    depositTotal: pricing.depositTotal,
    deliveryFee: pricing.deliveryFee,
    taxAmount: pricing.taxAmount,
    vendorFeeRate: pricing.vendorFeeRate,
    vendorFee: pricing.vendorFee,
    promoCodeId: input.promoCodeId ?? null,
    promoDiscount: pricing.promoDiscount,
    promoDiscountBornByPlatform:
      input.promoDiscountBornByPlatform ?? pricing.promoDiscount,
    capturedTotal: pricing.renterTotal,
  });
}

/**
 * Reprice a rescheduled period at the FROZEN unit price (plan §6, manual note 06 Jul 2022):
 * the rate in effect when the order was created, not today's tier.
 */
export function repriceAtFrozenRate(
  snapshot: PricingSnapshot,
  newPeriod: Period,
): { billingUnits: number; rentSubtotal: Rupiah } {
  const units = billingUnits(durationHours(newPeriod), snapshot.billingUnitHours);
  return {
    billingUnits: units,
    rentSubtotal: snapshot.unitPrice * BigInt(units) * BigInt(snapshot.qty),
  };
}

/** The subset of a line's frozen snapshot a reschedule needs to reprice it (B1/B3/I6). */
export type ReschedulePricingBasis = {
  unitPrice: Rupiah;
  billingUnitHours: number;
  qty: number;
  vendorFeeRate: number;
  renterFeeRate: number;
};

export type RepricedLine = {
  unitPrice: Rupiah;
  billingUnits: number;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  vendorFee: Rupiah;
};

/**
 * Full reprice of one line for a new period — the whole derived set, not just the subtotal.
 *
 * **B1.** `repriceAtFrozenRate` returns only `{billingUnits, rentSubtotal}`, but the line
 * also stores `renterFee` and `vendorFee`, both derived from that subtotal. Extending a
 * rental without recomputing them hands the vendor money the platform never took a fee on
 * and leaves the line's own fields disagreeing with each other. Both rates come from the
 * line (`vendorFeeRate` was already frozen; `renterFeeRate` is I6) — never from
 * `FEE_RATES`, so a rate change tomorrow cannot reach into an order placed today.
 *
 * **B2 — `min(frozen, today's tier)`.** The frozen rate was chosen for the ORIGINAL
 * duration's bracket. Applied verbatim to a longer rental it charges the short-rental rate
 * for every extra unit, so extending reliably costs more than cancelling and rebooking —
 * which makes the feature pointless for anyone who does the arithmetic. Taking the lower of
 * the two keeps plan §6's promise (a reschedule never costs MORE because the vendor raised
 * prices) without inverting it into a penalty. Deliberate divergence from the manual, per
 * the Fase 9 decision record; `currentTiers` omitted = pure frozen rate.
 */
export function repriceLineForPeriod(input: {
  basis: ReschedulePricingBasis;
  newPeriod: Period;
  /** Today's tiers for the item. Omit to price at the frozen rate with no fairness cap. */
  currentTiers?: readonly RentalPriceTier[];
}): RepricedLine {
  const hours = durationHours(input.newPeriod);
  const units = billingUnits(hours, input.basis.billingUnitHours);

  let unitPrice = input.basis.unitPrice;
  if (input.currentTiers && input.currentTiers.length > 0) {
    const currentTier = selectTier(input.currentTiers, hours);
    // No tier covers the new duration -> the vendor does not sell this length any more.
    // Fall back to the frozen rate rather than blocking a reschedule on the vendor's
    // current catalogue: the renter already holds a priced booking.
    if (currentTier && currentTier.pricePerUnit < unitPrice) {
      unitPrice = currentTier.pricePerUnit;
    }
  }

  const rentSubtotal = unitPrice * BigInt(units) * BigInt(input.basis.qty);

  return {
    unitPrice,
    billingUnits: units,
    rentSubtotal,
    renterFee: multiplyRupiah(rentSubtotal, input.basis.renterFeeRate),
    vendorFee: multiplyRupiah(rentSubtotal, input.basis.vendorFeeRate),
  };
}

export { roundRupiah };

/**
 * Fleet selection lives in `modules/delivery` (plan §3's module layout lists `delivery/`
 * as its own module), re-exported here because plan §6 introduces `selectFleet` in the
 * same breath as the pricing formulas ("Logika pemilihan fleet ... dipertahankan sebagai
 * fungsi murni (selectFleet(weightKg, volumeM3))"). Cart/Fase 4 code should import
 * whichever path reads more naturally at the call site — both resolve to the same
 * implementation, so there is nothing to keep in sync.
 */
export { selectFleet, findFleet, fitsFleet, DEFAULT_FLEETS, type Fleet } from "@/modules/delivery/policy";
