import { ValidationError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";

/**
 * Fase 10 — pure decision maths for a deposit settlement (plan §7.2).
 *
 * No I/O, so the awkward arithmetic (a claim bigger than the deposit, bigger than the
 * vendor's whole cut, or exactly equal to one of them) is unit-testable without a database.
 */

export type DepositSplitInput = {
  /** What `deposit_held` actually holds for this line — read from the account, not the snapshot. */
  depositHeld: Rupiah;
  /** What this line would have released to the vendor had nothing gone wrong. */
  vendorReleasable: Rupiah;
  /** Damage/loss awarded to the VENDOR. Funded from the renter's deposit. */
  awardToVendor: Rupiah;
  /** Compensation awarded to the RENTER. Funded from this line's vendor money. */
  awardToRenter: Rupiah;
};

export type DepositSplit = {
  depositToVendor: Rupiah;
  depositToRenter: Rupiah;
  /** Taken out of this line's vendor money and handed to the renter. */
  vendorDeduction: Rupiah;
  /** Vendor's award the deposit could not cover. */
  unrecoveredVendorClaim: Rupiah;
  /** Renter's award this line's vendor money could not cover. */
  unrecoveredRenterClaim: Rupiah;
  /** What the vendor actually gets released after the deduction. */
  vendorReleasedNet: Rupiah;
};

/**
 * Split one line's held deposit and, separately, compensate the renter out of the vendor's
 * own money — two awards with two different funding sources, never one signed number.
 *
 * ## Why two inputs and not one (the bug this shape exists to prevent)
 *
 * §7.2's sentence — "sisa klaim di atas deposit dipotong dari `vendor_pending`" — only
 * makes sense for a claim being paid TO the renter. Modelled as a single `awardToVendor`
 * whose excess spills into `vendor_pending`, a vendor's damage claim ends up CREDITING the
 * renter it was filed against: the deduction leaves the vendor and the only account left to
 * receive it is the renter's. The ledger still sums to zero, so nothing complains. Splitting
 * the input makes the wrong direction unrepresentable rather than merely discouraged.
 *
 * ## Capped, never negative (decision 3)
 *
 * Each award is capped by its own funding source. The renter has nothing held beyond the
 * deposit, and `vendor_pending` is store-scoped — driving it below zero would eat the money
 * owed on the store's OTHER lines, with no vendor-collection mechanism to unwind it until
 * Fase 11. Whatever a source cannot cover comes back as an `unrecovered*` figure so the
 * shortfall is recorded rather than quietly dropped.
 */
export function computeDepositSplit(input: DepositSplitInput): DepositSplit {
  if (input.depositHeld < 0n) throw new ValidationError("depositHeld tidak boleh negatif");
  if (input.vendorReleasable < 0n) throw new ValidationError("vendorReleasable tidak boleh negatif");
  if (input.awardToVendor < 0n) throw new ValidationError("awardToVendor tidak boleh negatif");
  if (input.awardToRenter < 0n) throw new ValidationError("awardToRenter tidak boleh negatif");

  // Vendor's award: funded by the deposit, and by nothing else.
  const depositToVendor =
    input.awardToVendor > input.depositHeld ? input.depositHeld : input.awardToVendor;
  const depositToRenter = input.depositHeld - depositToVendor;
  const unrecoveredVendorClaim = input.awardToVendor - depositToVendor;

  // Renter's award: funded by this line's vendor money, and by nothing else.
  const vendorDeduction =
    input.awardToRenter > input.vendorReleasable ? input.vendorReleasable : input.awardToRenter;
  const unrecoveredRenterClaim = input.awardToRenter - vendorDeduction;

  return {
    depositToVendor,
    depositToRenter,
    vendorDeduction,
    unrecoveredVendorClaim,
    unrecoveredRenterClaim,
    vendorReleasedNet: input.vendorReleasable - vendorDeduction,
  };
}

/** Ratings are 1-5 on every axis; anything else is a bug in the caller, not a user error to absorb. */
export const RATING_MIN = 1;
export const RATING_MAX = 5;

export function assertRating(label: string, value: number): void {
  if (!Number.isInteger(value) || value < RATING_MIN || value > RATING_MAX) {
    throw new ValidationError(`${label} harus bilangan bulat ${RATING_MIN}-${RATING_MAX}`);
  }
}

/** Plan §8 point 11: a review may be left for 30 days after the line settles. */
export const REVIEW_WINDOW_DAYS = 30;
