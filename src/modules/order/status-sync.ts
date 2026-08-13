import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { orderLine } from "@/db/schema/order";
import { shipment } from "@/db/schema/delivery";
import { withSerializableRetry } from "@/modules/availability/service";
import { durationHours, fromRangeLiteral } from "@/modules/availability/period";
import { doTransitionOrderLine } from "./service";
import { isFastLane, type BookingType } from "./auto-cancel";

/**
 * Plan §7.3's proportional thresholds. The manual assumed daily rentals; an hourly rental
 * must not wait a flat 24 hours to be considered picked up.
 */
export function startRentingThresholdHours(rentalDurationHours: number): number {
  return Math.min(24, rentalDurationHours);
}

export type RentingTrigger = "courier" | "cron";

export type StartRentingResult = {
  /** `false` simply means somebody else got there first — see the note below. */
  transitioned: boolean;
  trigger: RentingTrigger;
};

/**
 * Move `outForDelivery -> renting`. The ONE write path both the courier webhook and the
 * hourly cron go through (review B4).
 *
 * Precedence, stated rather than implied (review D3 deferred it, Fase 8 is when it is
 * due): **the courier is authoritative, the cron is only a fallback** for when no callback
 * ever arrives. Both call this, so whichever arrives first wins the guarded UPDATE and the
 * other gets `transitioned: false`.
 *
 * `false` is a SUCCESS, not an error. Returning a boolean rather than throwing matters
 * specifically because Inngest retries a failed step: if the cron treated "the webhook
 * already did it" as a failure, the job would retry forever against a line that is
 * already correct.
 */
export async function doStartRenting(
  tx: Tx,
  input: { orderLineId: string; trigger: RentingTrigger },
): Promise<StartRentingResult> {
  const transitioned = await doTransitionOrderLine(tx, {
    orderLineId: input.orderLineId,
    from: "outForDelivery",
    to: "renting",
    reason: input.trigger === "courier" ? "courier_delivered" : "auto_update_status",
  });

  return { transitioned, trigger: input.trigger };
}

export async function startRenting(
  db: Database,
  input: { orderLineId: string; trigger: RentingTrigger },
): Promise<StartRentingResult> {
  return withSerializableRetry(db, (tx) => doStartRenting(tx, input));
}

/**
 * Order lines the courier already marked delivered but whose rental has not started.
 *
 * This is the courier-authoritative path arriving late — e.g. the webhook was processed
 * while the order line was still `waitingForDelivery`, so the shipment says `delivered`
 * but the order never caught up. Fase 7 deliberately stops at storing shipment status;
 * this is where Fase 8 picks it up.
 */
export async function findLinesDeliveredByCourier(
  executor: Executor,
  limit = 200,
): Promise<string[]> {
  const rows = await executor
    .select({ id: orderLine.id })
    .from(orderLine)
    .innerJoin(shipment, eq(shipment.orderLineId, orderLine.id))
    .where(and(eq(orderLine.status, "outForDelivery"), eq(shipment.status, "delivered")))
    .limit(limit);

  return [...new Set(rows.map((row) => row.id))];
}

export type StatusUpdateCandidate = {
  id: string;
  bookingType: BookingType;
  durationHours: number;
};

/**
 * Lines whose §7.3 timer has elapsed with no courier callback — the cron fallback.
 *
 * `lane` splits the work exactly the way the auto-cancel job does (review B1): the fast
 * lane runs every 10 minutes for short windows, the slow lane hourly for the rest. Both
 * end up calling `doStartRenting`, so the split is purely about latency, never about
 * behaviour.
 */
export async function findLinesPastDeliveryThreshold(
  executor: Executor,
  input: { now: Date; lane: "fast" | "slow"; limit?: number },
): Promise<string[]> {
  const rows = await executor
    .select({
      id: orderLine.id,
      bookingType: orderLine.bookingType,
      period: orderLine.period,
      dispatchedAt: sql<Date>`${orderLine.updatedAt}`,
    })
    .from(orderLine)
    .where(eq(orderLine.status, "outForDelivery"))
    .limit(input.limit ?? 500);

  return rows
    .filter((row) => {
      const period = fromRangeLiteral(row.period);
      const rentalHours = durationHours(period);
      const fast = isFastLane({ bookingType: row.bookingType, durationHours: rentalHours });
      if ((input.lane === "fast") !== fast) return false;

      const thresholdHours = startRentingThresholdHours(rentalHours);
      const elapsedMs = input.now.getTime() - new Date(row.dispatchedAt).getTime();
      return elapsedMs >= thresholdHours * 60 * 60 * 1000;
    })
    .map((row) => row.id);
}

export { inArray };
