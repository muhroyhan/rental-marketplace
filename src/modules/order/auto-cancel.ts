import { addHours } from "@/lib/time";
import { openHoursCutoff, type StoreHour, type StoreHourOverride } from "@/modules/catalog/open-hours";
import type { OrderLineStatus } from "./policy";

export type BookingType = "instant" | "standard" | "delay";

/** Which order-line statuses plan §9's auto-cancel matrix has a rule for. */
export type AutoCancellableStatus = "awaitingConfirmation" | "waitingForDelivery";

export const AUTO_CANCELLABLE_STATUSES: readonly AutoCancellableStatus[] = [
  "awaitingConfirmation",
  "waitingForDelivery",
];

/**
 * Plan §9's auto-cancel matrix, verbatim.
 *
 * |               | waitingForDelivery          | awaitingConfirmation        | awaitingPayment |
 * |---------------|-----------------------------|-----------------------------|-----------------|
 * | Instant       | >1h from rental start       | >1h from order              | >2h             |
 * | Standard      | >24h from start (open hours)| >24h from order (open hours)| >2h             |
 * | Delay         | >24h from rental start      | >24h from order             | >2h             |
 *
 * The `awaitingPayment` column is deliberately absent here: Fase 5 already implements it
 * as `payment_intent.expires_at` (= checkout + 2h), which review D2 made the single
 * source of that deadline so the hold and the order can never drift apart. Re-deriving
 * "2 hours from order" here would recreate exactly the second clock D2 removed —
 * `expirePaymentIntents` owns that column, and the job simply calls it.
 */
export const AUTO_CANCEL_RULES: Record<
  AutoCancellableStatus,
  Record<BookingType, { hours: number; openHoursOnly: boolean }>
> = {
  awaitingConfirmation: {
    instant: { hours: 1, openHoursOnly: false },
    standard: { hours: 24, openHoursOnly: true },
    delay: { hours: 24, openHoursOnly: false },
  },
  waitingForDelivery: {
    instant: { hours: 1, openHoursOnly: false },
    standard: { hours: 24, openHoursOnly: true },
    delay: { hours: 24, openHoursOnly: false },
  },
};

/**
 * Which timestamp the deadline is measured from. `awaitingConfirmation` counts from when
 * the ORDER was placed; `waitingForDelivery` counts from when the RENTAL was due to start
 * (the vendor had until then plus the grace window to dispatch).
 */
export function anchorFor(
  status: AutoCancellableStatus,
  line: { orderCreatedAt: Date; periodStart: Date },
): Date {
  return status === "awaitingConfirmation" ? line.orderCreatedAt : line.periodStart;
}

/**
 * The newest anchor value that is already overdue at `now`.
 *
 * Returning a CUTOFF rather than a per-row deadline is what lets the job put a real time
 * predicate inside its guarded UPDATE (review A2): `WHERE status = $s AND anchor <= $cutoff`
 * is re-evaluated by Postgres atomically with the write, so a row whose anchor moved
 * (a Fase 9 reschedule shifting `period`) simply stops matching instead of being cancelled
 * on stale data (review A5).
 *
 * `null` means nothing of this (status, bookingType) can be overdue yet — for open-hours
 * rules that happens when the store has not been open long enough in total.
 */
export function autoCancelCutoff(input: {
  status: AutoCancellableStatus;
  bookingType: BookingType;
  now: Date;
  storeHours?: readonly StoreHour[];
  storeOverrides?: readonly StoreHourOverride[];
}): Date | null {
  const rule = AUTO_CANCEL_RULES[input.status][input.bookingType];

  if (!rule.openHoursOnly) {
    return addHours(input.now, -rule.hours);
  }

  return openHoursCutoff(input.storeHours ?? [], input.storeOverrides ?? [], input.now, rule.hours);
}

/**
 * Fast lane vs slow lane (review B1).
 *
 * Plan §10 split `auto-update-order-status-instant` to 10-15 minutes, but the reason it
 * gives is about the 1-hour AUTO-CANCEL window — a window that `auto-cancel-orders`, still
 * hourly, could overshoot by nearly 2x. The fix belongs to both jobs, and the real
 * predictor of how tight a deadline is isn't the booking type label but the window length:
 * a 3-hour standard rental needs the same responsiveness an instant booking does.
 */
export const FAST_LANE_MAX_DURATION_HOURS = 6;

export function isFastLane(input: { bookingType: BookingType; durationHours: number }): boolean {
  return input.bookingType === "instant" || input.durationHours < FAST_LANE_MAX_DURATION_HOURS;
}

/** Reason string stamped on `order_line.cancel_reason`, so the matrix row is auditable. */
export function autoCancelReason(status: AutoCancellableStatus): string {
  return status === "awaitingConfirmation"
    ? "auto_cancel_awaiting_confirmation"
    : "auto_cancel_waiting_for_delivery";
}

export type { OrderLineStatus };
