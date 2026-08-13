import { and, eq, inArray } from "drizzle-orm";
import type { Database, Executor } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { storeHour, storeHourOverride } from "@/db/schema/catalog";
import { durationHours, fromRangeLiteral } from "@/modules/availability/period";
import { withSerializableRetry } from "@/modules/availability/service";
import type { StoreHour, StoreHourOverride } from "@/modules/catalog/open-hours";
import {
  anchorFor,
  autoCancelCutoff,
  autoCancelReason,
  AUTO_CANCELLABLE_STATUSES,
  isFastLane,
  type AutoCancellableStatus,
  type BookingType,
} from "./auto-cancel";
import { doAutoCancelOrderLine, type AutoCancelLineResult } from "./service";

export type AutoCancelLane = "fast" | "slow";

export type AutoCancelSummary = {
  examined: number;
  cancelled: number;
  refunded: bigint;
};

type Candidate = {
  orderLineId: string;
  storeId: string;
  status: AutoCancellableStatus;
  bookingType: BookingType;
  orderCreatedAt: Date;
  periodStart: Date;
  durationHours: number;
};

async function loadCandidates(
  executor: Executor,
  lane: AutoCancelLane,
  limit: number,
): Promise<Candidate[]> {
  const rows = await executor
    .select({
      orderLineId: orderLine.id,
      storeId: orderLine.storeId,
      status: orderLine.status,
      bookingType: orderLine.bookingType,
      period: orderLine.period,
      orderCreatedAt: order.createdAt,
    })
    .from(orderLine)
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .where(inArray(orderLine.status, [...AUTO_CANCELLABLE_STATUSES]))
    .limit(limit);

  return rows
    .map((row) => {
      const period = fromRangeLiteral(row.period);
      return {
        orderLineId: row.orderLineId,
        storeId: row.storeId,
        status: row.status as AutoCancellableStatus,
        bookingType: row.bookingType,
        orderCreatedAt: row.orderCreatedAt,
        periodStart: period.start,
        durationHours: durationHours(period),
      };
    })
    .filter((candidate) => {
      const fast = isFastLane({
        bookingType: candidate.bookingType,
        durationHours: candidate.durationHours,
      });
      return (lane === "fast") === fast;
    });
}

/** Weekly hours + holiday overrides for one store, in the shape the open-hours engine wants. */
async function loadStoreSchedule(
  executor: Executor,
  storeId: string,
): Promise<{ hours: StoreHour[]; overrides: StoreHourOverride[] }> {
  const hourRows = await executor.select().from(storeHour).where(eq(storeHour.storeId, storeId));
  const overrideRows = await executor
    .select()
    .from(storeHourOverride)
    .where(eq(storeHourOverride.storeId, storeId));

  return {
    hours: hourRows.map((row) => ({
      dayOfWeek: row.dayOfWeek,
      opensAt: row.opensAt,
      closesAt: row.closesAt,
      isClosed: row.isClosed,
    })),
    overrides: overrideRows.map((row) => ({ date: row.date, isClosed: row.isClosed })),
  };
}

/**
 * Run plan §9's auto-cancel matrix over one lane.
 *
 * Each line is cancelled in its OWN transaction rather than one big sweep: a line whose
 * status moved between selection and write must not abort the whole batch, and — more
 * importantly — it must not drag its siblings' compensation along with it (review A2/A3).
 *
 * `doAutoCancelOrderLine` re-checks both the status and the time anchor inside the write,
 * so a candidate that the vendor confirmed a moment ago simply reports `skipped`.
 */
export async function runAutoCancel(
  db: Database,
  input: { lane: AutoCancelLane; now?: Date; limit?: number },
): Promise<AutoCancelSummary> {
  const now = input.now ?? new Date();
  const candidates = await loadCandidates(db, input.lane, input.limit ?? 500);

  const scheduleCache = new Map<string, { hours: StoreHour[]; overrides: StoreHourOverride[] }>();
  const summary: AutoCancelSummary = { examined: candidates.length, cancelled: 0, refunded: 0n };

  for (const candidate of candidates) {
    const rule = { status: candidate.status, bookingType: candidate.bookingType };

    // Only `standard` consults store hours, so only it pays for the lookup.
    let schedule = scheduleCache.get(candidate.storeId);
    if (!schedule && candidate.bookingType === "standard") {
      schedule = await loadStoreSchedule(db, candidate.storeId);
      scheduleCache.set(candidate.storeId, schedule);
    }

    const cutoff = autoCancelCutoff({
      ...rule,
      now,
      storeHours: schedule?.hours,
      storeOverrides: schedule?.overrides,
    });
    // `null` = the store has not even been open long enough for anything to be overdue.
    if (!cutoff) continue;

    const anchor = anchorFor(candidate.status, candidate);
    if (anchor > cutoff) continue;

    const result: AutoCancelLineResult = await withSerializableRetry(db, (tx) =>
      doAutoCancelOrderLine(tx, {
        orderLineId: candidate.orderLineId,
        expectedStatus: candidate.status,
        anchor: candidate.status === "awaitingConfirmation" ? "orderCreatedAt" : "periodStart",
        anchorCutoff: cutoff,
        reason: autoCancelReason(candidate.status),
        now,
      }),
    );

    if (result.status === "cancelled") {
      summary.cancelled += 1;
      summary.refunded += result.refunded;
    }
  }

  return summary;
}

export { and };
