import { allocateLargestRemainder, type Rupiah } from "@/lib/money";
import { IllegalTransitionError, ValidationError } from "@/lib/errors";
import type { EntryInput } from "@/modules/ledger/service";

export type OrderLineStatus =
  | "awaitingPayment"
  | "pendingVerification"
  | "awaitingConfirmation"
  | "awaitingReschedulePayment"
  | "waitingForDelivery"
  | "waitingForPickup"
  | "outForDelivery"
  | "renting"
  | "returned"
  | "completed"
  | "disputed"
  | "cancelled"
  | "declined";

export const TERMINAL_STATUSES: readonly OrderLineStatus[] = ["completed", "cancelled", "declined"];

export function isTerminal(status: OrderLineStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/**
 * Statuses a line passes through BEFORE the vendor has had a chance to confirm or decline
 * it. `awaitingConfirmation` is the vendor's actual decision point; `awaitingPayment` and
 * `pendingVerification` are strictly earlier (`payment/service.handlePaymentSucceededWebhook`
 * is the only place that ever moves a line OUT of `awaitingPayment`, and it always lands on
 * `awaitingConfirmation` — never past it).
 */
const PRE_VENDOR_CONFIRMATION_STATUSES: readonly OrderLineStatus[] = [
  "awaitingPayment",
  "pendingVerification",
  "awaitingConfirmation",
];

/**
 * Whether the vendor has already confirmed this line, from its CURRENT status alone.
 *
 * `order/service.renterCancel` needs this for plan §7.1's "cancelling after vendor confirm
 * forfeits the 5% service fee" rule. A plain `status !== "awaitingConfirmation"` check gets
 * `awaitingConfirmation` itself right but is wrong for `awaitingPayment`/`pendingVerification`
 * — both read as "not equal to awaitingConfirmation" and so were misreported as
 * vendor-confirmed, forfeiting the renter's service fee on a booking the vendor never even
 * saw yet.
 */
export function hasVendorConfirmed(status: OrderLineStatus): boolean {
  return !PRE_VENDOR_CONFIRMATION_STATUSES.includes(status);
}

// ---------------------------------------------------------------------------
// Aggregate order status (UI plan §4 / §12) — "worst-status-wins", never stored
// ---------------------------------------------------------------------------

/**
 * Plan §4's aggregate priority, most-unfinished to most-done. `order` itself carries no
 * status column — status lives on `order_line` because one order can span several stores,
 * each settling on its own schedule — so a renter-facing "order status" is always derived,
 * never read off a column.
 */
const AGGREGATE_PRIORITY: readonly Exclude<OrderLineStatus, "cancelled" | "declined">[] = [
  "disputed",
  "pendingVerification",
  "awaitingConfirmation",
  "awaitingPayment",
  "awaitingReschedulePayment",
  "waitingForDelivery",
  "waitingForPickup",
  "outForDelivery",
  "renting",
  "returned",
  "completed",
];

/**
 * `cancelled`/`declined` lines are ignored — a partially-cancelled order is not "worse" for
 * that, per plan §4 — UNLESS every line shares one of those two statuses, in which case
 * there is nothing else left to report and the order itself reads as cancelled/declined.
 * A mix of `cancelled` AND `declined` with no active lines resolves to `cancelled`: it is
 * the renter-initiated outcome, and a renter reading their own order list has more reason
 * to see "you cancelled this" than "the vendor declined this" when both happened across
 * different lines of the same order.
 */
export function deriveOrderStatus(lineStatuses: readonly OrderLineStatus[]): OrderLineStatus {
  const active = lineStatuses.filter((status) => status !== "cancelled" && status !== "declined");

  if (active.length === 0) {
    return lineStatuses.includes("cancelled") ? "cancelled" : "declined";
  }

  for (const candidate of AGGREGATE_PRIORITY) {
    if (active.includes(candidate)) return candidate;
  }

  // Unreachable while AGGREGATE_PRIORITY covers every non-terminal-exclusion status, but a
  // silent wrong answer is worse than a loud one if the enum ever grows without this list
  // growing to match.
  return active[0];
}

/**
 * Plan §9's transition table, verbatim — reproduced here, not redesigned. Reschedule
 * (`awaitingReschedulePayment` / `rescheduled`) is left out on purpose: it is Fase 9's own
 * state machine to design (the "kembali ke status asal" branch needs data this module
 * doesn't have yet), and leaving the edge out means a premature attempt fails loudly
 * instead of being silently permitted and inherited later.
 *
 * `waitingForPickup -> renting` and `outForDelivery -> renting` collapse the manual's two
 * physical hand-off paths (vendor hands the item directly to the renter vs. hands it to a
 * courier) into the same "renting starts" edge — courier-driven confirmation of the
 * second path is Fase 7's job, not this module's.
 *
 * `disputed -> completed` is Fase 10's addition. Resolving a dispute settles the line in
 * the SAME transaction that splits the deposit — the admin already knows every figure, and
 * routing back through `returned` would hand the line to `settle-completed-orders`, which
 * computes the vendor's release from the line's FROZEN snapshot and would therefore pay
 * back the very deduction the resolution just took. `disputed -> returned` survives for the
 * withdrawn/no-fault path, where nothing was deducted and normal settlement is correct.
 */
const TRANSITIONS: Partial<Record<OrderLineStatus, readonly OrderLineStatus[]>> = {
  awaitingPayment: ["pendingVerification", "awaitingConfirmation", "cancelled"],
  pendingVerification: ["awaitingConfirmation", "cancelled"],
  awaitingConfirmation: ["waitingForDelivery", "waitingForPickup", "declined", "cancelled"],
  waitingForDelivery: ["outForDelivery", "cancelled"],
  waitingForPickup: ["renting", "cancelled"],
  outForDelivery: ["renting", "cancelled"],
  renting: ["returned"],
  returned: ["completed", "disputed"],
  disputed: ["returned", "completed"],
};

export function canTransition(from: OrderLineStatus, to: OrderLineStatus): boolean {
  return (TRANSITIONS[from] ?? []).includes(to);
}

export function assertTransition(from: OrderLineStatus, to: OrderLineStatus): void {
  if (!canTransition(from, to)) throw new IllegalTransitionError(from, to);
}

/** Why a line was cancelled. Named so it can be reported and asserted, not free text. */
export type CancelReason =
  | "payment_expired"
  | "inventory_lost"
  | "renter_cancelled"
  | "vendor_declined"
  | "system_cancelled";

// ---------------------------------------------------------------------------
// Split payment planning (review C1)
// ---------------------------------------------------------------------------

export type FundingPlan = {
  total: Rupiah;
  balancePortion: Rupiah;
  gatewayPortion: Rupiah;
};

/**
 * Decide how much of `total` the renter's existing balance covers (plan §8 point 7:
 * balance first, remainder to the gateway).
 *
 * A negative balance contributes nothing — the renter owes us, they have nothing to spend.
 *
 * This function USED to claim that split payment and debt settlement "can never both apply
 * to the same checkout, which is worth relying on". That was false and expensive (review
 * P2.1/P2.2): the implication only holds while `outstanding debt_claim` guarantees a
 * negative balance, and nothing enforced that — a refund, reschedule credit or dispute
 * credit landing after a late fee left a positive balance beside a live claim. Callers then
 * skipped a check they needed, `balancePortion` overshot the order's own value, and the
 * capture split every obligation by a negative weight.
 *
 * `payment/debt.settleDebtFromBalance` now restores the invariant at every credit path, and
 * `assertFundingSane` below re-checks it at the point that actually depends on it. Do not
 * re-derive the guarantee from this comment; assert it.
 */
export function planFunding(total: Rupiah, spendableBalance: Rupiah): FundingPlan {
  const usable = spendableBalance > 0n ? spendableBalance : 0n;
  const balancePortion = usable > total ? total : usable;
  return { total, balancePortion, gatewayPortion: total - balancePortion };
}

/**
 * The funding invariant capture depends on, checked where it is cheap to check (P2.1).
 *
 * `orderFunding` (= `capturedTotal`) is what the ORDER is worth; `debtAmount` rides along in
 * the same payment but is not part of it (review E2). A `balancePortion` larger than the
 * order plus its debt cannot be split into legs that mean anything, and the symptom is a
 * NEGATIVE gateway leg — which the capture path used to clamp to zero, quietly losing the
 * gateway's real cash from the books.
 *
 * Once `settleDebtFromBalance` keeps `outstanding debt_claim ⟹ balance < 0` true, a
 * non-zero `debtAmount` forces `balancePortion` to 0 and this can never fire. That is the
 * point: it is an assertion about a restored invariant, not a branch with a fallback.
 */
export function assertFundingSane(input: {
  balancePortion: Rupiah;
  orderFunding: Rupiah;
  debtAmount: Rupiah;
}): void {
  if (input.balancePortion > input.orderFunding + input.debtAmount) {
    throw new ValidationError(
      `balancePortion (${input.balancePortion}) melebihi orderFunding + debt (${input.orderFunding} + ${input.debtAmount})`,
    );
  }
  if (input.debtAmount > 0n && input.balancePortion > input.orderFunding) {
    throw new ValidationError(
      `balancePortion (${input.balancePortion}) melebihi nilai order (${input.orderFunding}) padahal ada utang ${input.debtAmount} — invariant debt_claim/saldo rusak`,
    );
  }
}

// ---------------------------------------------------------------------------
// Capture entries (review B2)
// ---------------------------------------------------------------------------

/** What one order line owes to each destination once its money is captured (plan §7.2). */
export type LineObligations = {
  orderLineId: string;
  storeId: string;
  vendorPending: Rupiah;
  depositHeld: Rupiah;
  courierPayable: Rupiah;
  platformRevenue: Rupiah;
  promoExpense: Rupiah;
};

/**
 * Break one order line's captured money into the obligations it creates.
 *
 * Sign convention per `modules/ledger/service`: obligations are negative (we owe them),
 * `promo_expense` is positive (a cost). The vendor absorbs their share of the discount by
 * having it deducted from what we owe them.
 */
export function lineObligations(input: {
  orderLineId: string;
  storeId: string;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  vendorFee: Rupiah;
  depositTotal: Rupiah;
  deliveryFee: Rupiah;
  promoDiscount: Rupiah;
  promoDiscountBornByPlatform: Rupiah;
}): LineObligations {
  const bornByVendor = input.promoDiscount - input.promoDiscountBornByPlatform;

  return {
    orderLineId: input.orderLineId,
    storeId: input.storeId,
    vendorPending: -(input.rentSubtotal - input.vendorFee - bornByVendor),
    depositHeld: -input.depositTotal,
    courierPayable: -input.deliveryFee,
    platformRevenue: -(input.renterFee + input.vendorFee),
    promoExpense: input.promoDiscountBornByPlatform,
  };
}

/**
 * Build the ledger entries for ONE funding leg of a capture.
 *
 * Split payment produces two independent zero-sum transactions (review B2), so each
 * obligation is divided between the legs in proportion to how much each leg funded.
 * `allocateLargestRemainder` keeps the halves summing to the whole exactly — the same
 * lost-rupiah trap as review F1, one layer down.
 */
export function captureEntriesForLeg(input: {
  /** `platform_cash` for the gateway leg, `renter_balance_reserved` for the balance leg. */
  fundingAccount: "platform_cash" | "renter_balance_reserved";
  fundingScopeId?: string | null;
  /** How much this leg contributes. */
  legAmount: Rupiah;
  /** How much the whole capture is worth, across both legs. */
  captureTotal: Rupiah;
  obligations: readonly LineObligations[];
}): EntryInput[] {
  if (input.legAmount === 0n) return [];

  const otherAmount = input.captureTotal - input.legAmount;
  const weights = [input.legAmount, otherAmount];
  const share = (amount: Rupiah): Rupiah => allocateLargestRemainder(amount, weights)[0];

  const entries: EntryInput[] = [
    { kind: input.fundingAccount, scopeId: input.fundingScopeId ?? null, amount: input.legAmount },
  ];

  for (const obligation of input.obligations) {
    entries.push(
      { kind: "vendor_pending", scopeId: obligation.storeId, amount: share(obligation.vendorPending) },
      { kind: "deposit_held", scopeId: obligation.orderLineId, amount: share(obligation.depositHeld) },
      { kind: "courier_payable", scopeId: null, amount: share(obligation.courierPayable) },
      { kind: "platform_revenue", scopeId: null, amount: share(obligation.platformRevenue) },
      { kind: "promo_expense", scopeId: null, amount: share(obligation.promoExpense) },
    );
  }

  const merged = mergeEntries(entries);

  /**
   * Each obligation is rounded on its own, so the per-field roundings can accumulate and
   * leave the leg a rupiah or two off zero — `allocateLargestRemainder` guarantees each FIELD
   * splits exactly, not that a sum of independently split fields does. Two fields of
   * Rp 1 over equal weights already breaks it: both leftovers land on the same leg.
   *
   * The funding amount is authoritative (it is real money), so the residual is absorbed by
   * `platform_revenue`. The platform eating sub-rupiah rounding is the only allocation
   * that cannot shortchange a renter or a vendor.
   */
  const residual = merged.reduce((sum, entry) => sum + entry.amount, 0n);
  if (residual !== 0n) {
    const sink = merged.find((entry) => entry.kind === "platform_revenue");
    if (sink) sink.amount -= residual;
    else merged.push({ kind: "platform_revenue", scopeId: null, amount: -residual });
  }

  return merged.filter((entry) => entry.amount !== 0n);
}

// ---------------------------------------------------------------------------
// Post-capture refund reversal (Fase 6 — declineOrder / renterCancel)
// ---------------------------------------------------------------------------

/**
 * Reverse a percentage of one line's ALREADY-CAPTURED obligations back to the renter.
 *
 * `modules/refund/policy.computeRefund` decides HOW MUCH (via the frozen cancellation
 * tier); this decides WHICH LEDGER ACCOUNT gives it back. The two absolute plan §7.1
 * rules — deposit always 100%, delivery full-unless-booked — apply directly from the
 * refund breakdown's `depositRefund`/`deliveryRefund`, independent of the tier percentage.
 * Everything tied to the RENT value (the vendor's cut, the vendor's share of the fee, the
 * platform's promo subsidy) reverses at the SAME `refundPercent`, because all three were
 * carved out of that one rent transaction being partially unwound. The renter's own
 * service fee is separate again — it is forfeited or not per `renterFeeRefund`'s binary
 * rule (plan §7.1: forfeited only when the renter cancels after vendor confirmation),
 * never partial.
 *
 * `platform_cash` never appears here: capturing money into `vendor_pending` etc. does not
 * move it out of `platform_cash` (see the sign-convention note in
 * `modules/ledger/service`), so refunding it is just re-labelling those SAME liabilities
 * as owed to the renter instead — no new cash entry needed. The construction below is
 * verified to sum to zero for every plan §7.1 scenario (100% system/vendor cancel, 100%
 * renter cancel losing the service fee, partial tiers, courier-booked partial delivery
 * refund) in `policy.test.ts`.
 */
export function lineRefundEntries(input: {
  storeId: string;
  orderLineId: string;
  renterId: string;
  rentSubtotal: Rupiah;
  renterFee: Rupiah;
  vendorFee: Rupiah;
  promoDiscountBornByPlatform: Rupiah;
  promoDiscountBornByVendor: Rupiah;
  /** Ceiling this line was ever charged (review E3) — the reversal never exceeds it. */
  capturedTotal: Rupiah;
  refund: { refundPercent: number; deliveryRefund: Rupiah; depositRefund: Rupiah; renterFeeRefund: Rupiah };
}): EntryInput[] {
  const percent = BigInt(input.refund.refundPercent);
  // Same primitive as `captureEntriesForLeg`: each field is its own 2-way split between
  // "reversed" and "kept", weighted `[percent, 100-percent]` — not plain truncating
  // division, so a field split at e.g. 33% doesn't habitually round down against the
  // renter.
  const pct = (amount: Rupiah): Rupiah => allocateLargestRemainder(amount, [percent, 100n - percent])[0];

  const vendorPendingReversal = pct(
    input.rentSubtotal - input.vendorFee - input.promoDiscountBornByVendor,
  );
  const platformRevenueReversal = input.refund.renterFeeRefund + pct(input.vendorFee);
  const promoExpenseReversal = pct(input.promoDiscountBornByPlatform);

  const entries: EntryInput[] = [
    { kind: "vendor_pending", scopeId: input.storeId, amount: vendorPendingReversal },
    { kind: "deposit_held", scopeId: input.orderLineId, amount: input.refund.depositRefund },
    { kind: "courier_payable", scopeId: null, amount: input.refund.deliveryRefund },
    { kind: "platform_revenue", scopeId: null, amount: platformRevenueReversal },
    { kind: "promo_expense", scopeId: null, amount: -promoExpenseReversal },
  ];

  const rawReclaimed = entries.reduce((sum, entry) => sum + entry.amount, 0n);

  /**
   * `vendorPendingReversal` and `platformRevenueReversal` are each truncated
   * independently, so — the same lesson as review F1, one layer down — summing them can
   * drift a rupiah from the true proportion, occasionally past `capturedTotal` (review
   * E3: the ledger's sum-zero trigger guarantees BALANCE, not BOUNDS). A sub-rupiah
   * rounding artefact is not a reason to refuse a legitimate refund, so this clamps
   * rather than throws — same sink (`platform_revenue`) `captureEntriesForLeg` uses for
   * its own rounding.
   */
  const reclaimed = rawReclaimed > input.capturedTotal ? input.capturedTotal : rawReclaimed;
  if (reclaimed !== rawReclaimed) {
    const sink = entries.find((entry) => entry.kind === "platform_revenue")!;
    sink.amount -= rawReclaimed - reclaimed;
  }

  // What is reclaimed from those liabilities is exactly what the renter is credited —
  // no separate `platform_cash` leg, per the note above.
  entries.push({ kind: "renter_balance", scopeId: input.renterId, amount: -reclaimed });

  return mergeEntries(entries);
}

/**
 * Merge entries that target the same account so one transaction never posts two rows for
 * it. Cosmetic for correctness, but it keeps the audit trail readable and makes the
 * zero-sum check easier to reason about by hand.
 */
export function mergeEntries(entries: readonly EntryInput[]): EntryInput[] {
  const merged = new Map<string, EntryInput>();

  for (const entry of entries) {
    const key = `${entry.kind}::${entry.scopeId ?? ""}`;
    const existing = merged.get(key);
    if (existing) existing.amount += entry.amount;
    else merged.set(key, { ...entry });
  }

  return [...merged.values()].filter((entry) => entry.amount !== 0n);
}
