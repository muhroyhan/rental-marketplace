import type { Rupiah } from "@/lib/money";
import { ValidationError } from "@/lib/errors";

export type CancellationPolicyType =
  | "no_cancellation"
  | "immediate_14_days"
  | "immediate_7_days"
  | "last_minute";

export type CancelActor = "renter" | "vendor" | "system";

export type RefundTier = {
  /** Lower bound, in hours before rental start, at which `refundPercent` applies. */
  minHoursBeforeStart: number;
  refundPercent: number;
};

export type CancellationPolicyData = {
  type: CancellationPolicyType;
  /**
   * §7.1 grants "No Cancellation" a full refund while the vendor has not confirmed yet.
   * Kept as a flag rather than hardcoded so admins can extend it to other policies.
   */
  fullRefundBeforeVendorConfirm: boolean;
  tiers: readonly RefundTier[];
};

const HOURS_PER_DAY = 24;

/**
 * §7.1's matrix as data — the plan requires these be editable without a deploy, so they
 * seed `cancellation_policy_tier` rather than living in code paths.
 */
export const DEFAULT_POLICIES: Readonly<Record<CancellationPolicyType, CancellationPolicyData>> =
  Object.freeze({
    no_cancellation: {
      type: "no_cancellation",
      fullRefundBeforeVendorConfirm: true,
      tiers: [{ minHoursBeforeStart: 0, refundPercent: 0 }],
    },
    immediate_14_days: {
      type: "immediate_14_days",
      fullRefundBeforeVendorConfirm: false,
      tiers: [
        { minHoursBeforeStart: 14 * HOURS_PER_DAY, refundPercent: 100 },
        { minHoursBeforeStart: 48, refundPercent: 50 },
        { minHoursBeforeStart: 0, refundPercent: 0 },
      ],
    },
    immediate_7_days: {
      type: "immediate_7_days",
      fullRefundBeforeVendorConfirm: false,
      tiers: [
        { minHoursBeforeStart: 7 * HOURS_PER_DAY, refundPercent: 100 },
        { minHoursBeforeStart: 24, refundPercent: 50 },
        { minHoursBeforeStart: 0, refundPercent: 0 },
      ],
    },
    last_minute: {
      type: "last_minute",
      fullRefundBeforeVendorConfirm: false,
      tiers: [{ minHoursBeforeStart: 0, refundPercent: 100 }],
    },
  });

/** Highest tier whose threshold the remaining lead time still clears. */
export function selectRefundTier(
  tiers: readonly RefundTier[],
  hoursBeforeStart: number,
): RefundTier | null {
  const eligible = tiers.filter((tier) => hoursBeforeStart >= tier.minHoursBeforeStart);
  if (eligible.length === 0) return null;
  return eligible.reduce((best, tier) =>
    tier.minHoursBeforeStart > best.minHoursBeforeStart ? tier : best,
  );
}

export function refundPercentFor(
  policy: CancellationPolicyData,
  input: { hoursBeforeStart: number; vendorConfirmed: boolean; cancelledBy: CancelActor },
): number {
  // §7.1: the renter never absorbs the other side's decision.
  if (input.cancelledBy !== "renter") return 100;
  if (policy.fullRefundBeforeVendorConfirm && !input.vendorConfirmed) return 100;
  return selectRefundTier(policy.tiers, input.hoursBeforeStart)?.refundPercent ?? 0;
}

/** What the renter actually paid for this line, split so each part can follow its own rule. */
export type CapturedAmounts = {
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  deliveryFee: Rupiah;
  deposit: Rupiah;
};

export type RefundBreakdown = {
  refundPercent: number;
  rentRefund: Rupiah;
  renterFeeRefund: Rupiah;
  deliveryRefund: Rupiah;
  depositRefund: Rupiah;
  courierCancelFee: Rupiah;
  total: Rupiah;
};

export function capturedTotal(captured: CapturedAmounts): Rupiah {
  return captured.rentSubtotal + captured.renterFee + captured.deliveryFee + captured.deposit;
}

/**
 * §7.1, in full.
 *
 * Cross-policy rules layered on top of the percentage matrix:
 * - renter cancelling after vendor confirmation forfeits the 5% service fee;
 * - vendor decline / vendor cancel / system auto-cancel refunds 100% including all fees;
 * - the deposit always comes back in full, whatever the policy says;
 * - delivery comes back in full unless the courier was already booked, minus its cancel fee.
 *
 * The destination is always Platform Balance, never the original payment source — so this
 * function returns one figure and callers do not choose where it lands.
 */
export function computeRefund(input: {
  policy: CancellationPolicyData;
  captured: CapturedAmounts;
  cancelledBy: CancelActor;
  vendorConfirmed: boolean;
  hoursBeforeStart: number;
  courierBooked?: boolean;
  courierCancelFee?: Rupiah;
}): RefundBreakdown {
  const percent = refundPercentFor(input.policy, {
    hoursBeforeStart: input.hoursBeforeStart,
    vendorConfirmed: input.vendorConfirmed,
    cancelledBy: input.cancelledBy,
  });

  const rentRefund = (input.captured.rentSubtotal * BigInt(percent)) / 100n;

  const renterFeeRefund =
    input.cancelledBy === "renter" && input.vendorConfirmed ? 0n : input.captured.renterFee;

  const courierCancelFee = input.courierBooked ? (input.courierCancelFee ?? 0n) : 0n;
  const cappedCourierFee =
    courierCancelFee > input.captured.deliveryFee ? input.captured.deliveryFee : courierCancelFee;
  const deliveryRefund = input.captured.deliveryFee - cappedCourierFee;

  // Deposit is money held, not money earned — it returns in full on any cancellation.
  const depositRefund = input.captured.deposit;

  return {
    refundPercent: percent,
    rentRefund,
    renterFeeRefund,
    deliveryRefund,
    depositRefund,
    courierCancelFee: cappedCourierFee,
    total: rentRefund + renterFeeRefund + deliveryRefund + depositRefund,
  };
}

// ---------------------------------------------------------------------------
// E2 — a debt settlement is not part of the order
// ---------------------------------------------------------------------------

/**
 * One checkout payment can satisfy two unrelated ledger transactions: the order itself,
 * and the repayment of a pre-existing negative balance that plan §7.2 forces onto the
 * next checkout.
 *
 * Only the order part is refundable. Folding the repayment into the order would mean a
 * "100% refund" hands back money that settled a debt which stays settled — free money the
 * renter could farm by checking out and cancelling repeatedly (review E2).
 */
export type PaymentComposition = {
  /** Belongs to the order; refundable. */
  orderCaptured: Rupiah;
  /** Repayment of a prior negative balance; its own ledger transaction, never refundable. */
  debtSettlement: Rupiah;
};

export function refundableBase(payment: PaymentComposition): Rupiah {
  return payment.orderCaptured;
}

export function totalCharged(payment: PaymentComposition): Rupiah {
  return payment.orderCaptured + payment.debtSettlement;
}

// ---------------------------------------------------------------------------
// E3 — bounds, which the ledger's sum-zero trigger cannot provide
// ---------------------------------------------------------------------------

export class OverRefundError extends ValidationError {
  constructor(scope: string, attempted: Rupiah, captured: Rupiah) {
    super(
      `Refund melebihi jumlah tertagih untuk ${scope}: ${attempted} > ${captured}`,
    );
  }
}

/**
 * `Σ refunds ≤ Σ captured`.
 *
 * The DEFERRABLE constraint trigger on `ledger_entry` enforces that each transaction sums
 * to zero, which a wildly oversized refund satisfies perfectly — balance is not the same
 * as bounds. This is the missing half.
 */
export function assertRefundWithinCaptured(
  scope: string,
  priorRefunds: readonly Rupiah[],
  newRefund: Rupiah,
  captured: Rupiah,
): void {
  if (newRefund < 0n) throw new ValidationError(`Refund tidak boleh negatif: ${newRefund}`);

  const total = priorRefunds.reduce((sum, amount) => sum + amount, 0n) + newRefund;
  if (total > captured) throw new OverRefundError(scope, total, captured);
}

export function remainingRefundable(
  priorRefunds: readonly Rupiah[],
  captured: Rupiah,
): Rupiah {
  const used = priorRefunds.reduce((sum, amount) => sum + amount, 0n);
  const remaining = captured - used;
  return remaining > 0n ? remaining : 0n;
}

/**
 * Clamp a refund/credit to what is still refundable.
 *
 * This is what bounds the reschedule-shortening credit (review C3): the promo discount
 * stays frozen in absolute rupiah, and the credit can never exceed `captured − already
 * refunded`, so a large frozen discount on a shrunken subtotal cannot pay out more than
 * the renter ever handed over. The full reschedule pricing flow itself is Fase 9.
 */
export function clampRefund(
  requested: Rupiah,
  priorRefunds: readonly Rupiah[],
  captured: Rupiah,
): Rupiah {
  if (requested <= 0n) return 0n;
  const remaining = remainingRefundable(priorRefunds, captured);
  return requested > remaining ? remaining : requested;
}

/** Order-level guard: per-line checks alone cannot catch a total that overshoots. */
export function assertOrderRefundWithinCaptured(
  lineRefunds: readonly Rupiah[],
  orderCaptured: Rupiah,
): void {
  const total = lineRefunds.reduce((sum, amount) => sum + amount, 0n);
  if (total > orderCaptured) throw new OverRefundError("order", total, orderCaptured);
}
