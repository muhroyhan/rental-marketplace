import type { Rupiah } from "@/lib/money";

export type PromoType = "percent" | "fixed";
export type PromoScope = "all" | "store" | "category" | "delivery";
export type PromoStatus = "scheduled" | "active" | "expired" | "disabled";
export type PromoUsageState = "reserved" | "consumed" | "voided";

export type PromoDefinition = {
  id: string;
  type: PromoType;
  scope: PromoScope;
  status: PromoStatus;
  /** Percent 1-100 when `type='percent'`, otherwise absolute rupiah. */
  value: bigint;
  maxDiscount: Rupiah | null;
  minTransaction: Rupiah;
  quota: number | null;
  perUserLimit: number | null;
  /** 0-100. The remainder of the discount is borne by the vendor. */
  platformBornePercent: number;
  startsAt: Date;
  endsAt: Date;
  storeIds?: readonly string[];
  categoryIds?: readonly string[];
};

export type PromoCartLine = {
  storeId: string;
  categoryId: string;
  rentSubtotal: Rupiah;
  deliveryFee: Rupiah;
};

/**
 * A usage row only counts against the quota while it is `reserved` or `consumed`.
 *
 * The manual treated usage as an insert-only counter, which permanently burned quota on
 * orders that were later cancelled (review C2). `voided` hands the slot back.
 */
export function consumesQuota(state: PromoUsageState): boolean {
  return state === "reserved" || state === "consumed";
}

export function countConsumingUsages(states: readonly PromoUsageState[]): number {
  return states.filter(consumesQuota).length;
}

export function hasQuotaRemaining(quota: number | null, consumingCount: number): boolean {
  return quota === null || consumingCount < quota;
}

export type PromoRejection =
  | "not_active"
  | "not_started"
  | "expired"
  | "below_min_transaction"
  | "no_eligible_lines"
  | "quota_exhausted"
  | "per_user_limit_reached";

/** The portion of the cart this promo may discount, per its scope. */
export function eligibleBase(promo: PromoDefinition, lines: readonly PromoCartLine[]): Rupiah {
  switch (promo.scope) {
    case "all":
      return lines.reduce((sum, line) => sum + line.rentSubtotal, 0n);
    case "store": {
      const allowed = new Set(promo.storeIds ?? []);
      return lines
        .filter((line) => allowed.has(line.storeId))
        .reduce((sum, line) => sum + line.rentSubtotal, 0n);
    }
    case "category": {
      const allowed = new Set(promo.categoryIds ?? []);
      return lines
        .filter((line) => allowed.has(line.categoryId))
        .reduce((sum, line) => sum + line.rentSubtotal, 0n);
    }
    case "delivery":
      return lines.reduce((sum, line) => sum + line.deliveryFee, 0n);
  }
}

/** Cart value the `minTransaction` threshold is measured against: rental value, excluding delivery. */
export function cartTransactionValue(lines: readonly PromoCartLine[]): Rupiah {
  return lines.reduce((sum, line) => sum + line.rentSubtotal, 0n);
}

/** Raw discount before eligibility gates. Never exceeds the base it applies to. */
export function computeDiscount(promo: PromoDefinition, base: Rupiah): Rupiah {
  if (base <= 0n) return 0n;

  let discount: Rupiah;
  if (promo.type === "percent") {
    // Floor, so rounding never favours the renter over the recorded ledger amount.
    discount = (base * promo.value) / 100n;
    if (promo.maxDiscount !== null && discount > promo.maxDiscount) {
      discount = promo.maxDiscount;
    }
  } else {
    discount = promo.value;
  }

  return discount > base ? base : discount;
}

/** Split per `platformBornePercent`; the vendor absorbs the remainder (plan §6). */
export function splitDiscountBearing(
  discount: Rupiah,
  platformBornePercent: number,
): { platform: Rupiah; vendor: Rupiah } {
  const platform = (discount * BigInt(platformBornePercent)) / 100n;
  return { platform, vendor: discount - platform };
}

export type PromoApplication =
  | {
      ok: true;
      discount: Rupiah;
      platformBorne: Rupiah;
      vendorBorne: Rupiah;
      eligibleBase: Rupiah;
    }
  | { ok: false; reason: PromoRejection };

/**
 * Evaluate a promo against a cart. Pure — quota state is passed in, never queried here.
 */
export function applyPromo(input: {
  promo: PromoDefinition;
  lines: readonly PromoCartLine[];
  now: Date;
  consumingCount?: number;
  userConsumingCount?: number;
}): PromoApplication {
  const { promo, lines, now } = input;

  if (promo.status === "disabled" || promo.status === "expired") {
    return { ok: false, reason: "not_active" };
  }
  if (now.getTime() < promo.startsAt.getTime()) return { ok: false, reason: "not_started" };
  if (now.getTime() >= promo.endsAt.getTime()) return { ok: false, reason: "expired" };

  if (!hasQuotaRemaining(promo.quota, input.consumingCount ?? 0)) {
    return { ok: false, reason: "quota_exhausted" };
  }
  if (
    promo.perUserLimit !== null &&
    (input.userConsumingCount ?? 0) >= promo.perUserLimit
  ) {
    return { ok: false, reason: "per_user_limit_reached" };
  }

  if (cartTransactionValue(lines) < promo.minTransaction) {
    return { ok: false, reason: "below_min_transaction" };
  }

  const base = eligibleBase(promo, lines);
  if (base <= 0n) return { ok: false, reason: "no_eligible_lines" };

  const discount = computeDiscount(promo, base);
  const split = splitDiscountBearing(discount, promo.platformBornePercent);

  return {
    ok: true,
    discount,
    platformBorne: split.platform,
    vendorBorne: split.vendor,
    eligibleBase: base,
  };
}

/** Legal usage-state transitions. Anything else is a bug, not a no-op. */
const USAGE_TRANSITIONS: Record<PromoUsageState, readonly PromoUsageState[]> = {
  reserved: ["consumed", "voided"],
  consumed: [],
  voided: [],
};

export function canTransitionUsage(from: PromoUsageState, to: PromoUsageState): boolean {
  return USAGE_TRANSITIONS[from].includes(to);
}
