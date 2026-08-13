import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { Database, Executor } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { promoCode } from "@/db/schema/promo";
import { store, item } from "@/db/schema/catalog";
import { jakartaParts } from "@/lib/time";

/**
 * `auto-update-promo-status` (plan §10). Flips promos into `active` once they start and
 * `expired` once they end.
 *
 * Both statements are guarded on the CURRENT status, so a re-run touches nothing —
 * cheaper and safer than tracking "last run at". Note the interaction with review C1:
 * a promo expiring here can never change what an existing order pays, because the
 * discount was frozen onto `order_line` at checkout.
 */
export async function syncPromoStatuses(
  db: Database,
  now: Date = new Date(),
): Promise<{ activated: number; expired: number }> {
  const activated = await db
    .update(promoCode)
    .set({ status: "active" })
    .where(and(eq(promoCode.status, "scheduled"), lte(promoCode.startsAt, now), gt(promoCode.endsAt, now)))
    .returning({ id: promoCode.id });

  const expired = await db
    .update(promoCode)
    .set({ status: "expired" })
    .where(and(sql`${promoCode.status} IN ('scheduled','active')`, lte(promoCode.endsAt, now)))
    .returning({ id: promoCode.id });

  return { activated: activated.length, expired: expired.length };
}

/**
 * `reset-cancel-counter` (plan §10, 1 January 00:00 WIB).
 *
 * Guarded on `cancel_counter_reset_at` rather than "run once a year and hope": if the job
 * misfires twice on 1 January, the second run finds the year already stamped and does
 * nothing. Idempotent by construction, like every other job here.
 */
export async function resetVendorCancelCounters(
  db: Database,
  now: Date = new Date(),
): Promise<{ reset: number }> {
  const { year } = jakartaParts(now);
  const startOfYear = new Date(Date.UTC(year, 0, 1) - 7 * 60 * 60 * 1000);

  const reset = await db
    .update(store)
    .set({ cancelCounter: 0, cancelCounterResetAt: now })
    .where(
      and(
        gt(store.cancelCounter, 0),
        or(isNull(store.cancelCounterResetAt), lte(store.cancelCounterResetAt, startOfYear)),
      ),
    )
    .returning({ id: store.id });

  return { reset: reset.length };
}

/**
 * Order lines stuck in `pendingVerification` (plan §10's `autoCancelOrderInvalidIdentification`
 * and its 19:00 reminder sibling).
 *
 * Worth being straight about: **nothing currently puts a line INTO this status.** Plan §9
 * routes `awaitingPayment -> pendingVerification` when the renter is not yet fully
 * verified, but Fase 5's payment webhook always goes straight to `awaitingConfirmation`.
 * Wiring that gate would change the payment path and every existing checkout test, so it
 * is left alone here. These two queries are correct against the status and will start
 * returning rows the moment the gate is added — the jobs are real, their input is not
 * produced yet.
 */
export async function findPendingVerificationLines(
  executor: Executor,
  input: { olderThan: Date; limit?: number },
): Promise<{ id: string; renterId: string }[]> {
  const rows = await executor
    .select({ id: orderLine.id, renterId: order.renterId })
    .from(orderLine)
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .where(and(eq(orderLine.status, "pendingVerification"), lte(order.createdAt, input.olderThan)))
    .limit(input.limit ?? 200);

  return rows;
}

/**
 * `generate-sitemap` (plan §10).
 *
 * Fase 8 owns the schedule; Fase 14 owns discovery and SEO, which is where the public URL
 * structure and somewhere to serve the file from will exist. So this collects exactly what
 * a sitemap needs — the published item slugs — and returns them. It is a real query over
 * real data, not a stub that pretends; what it deliberately does NOT do is invent a
 * hosting story that Fase 14 has not decided yet.
 */
export async function collectSitemapEntries(
  executor: Executor,
  limit = 50_000,
): Promise<{ slug: string; updatedAt: Date }[]> {
  return executor
    .select({ slug: item.slug, updatedAt: item.updatedAt })
    .from(item)
    .where(eq(item.isPublished, true))
    .limit(limit);
}
