import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { order, orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { NotFoundError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { withSerializableRetry } from "@/modules/availability/service";
import { accountBalance, postLedgerTransaction } from "@/modules/ledger/service";
import { hasOpenDispute } from "@/modules/dispute/service";
import { settleDebtFromBalance } from "@/modules/payment/debt";
import { lineObligations } from "./policy";
import { maybeConsumeOrderPromo } from "./service";

export type SettlementResult =
  | { status: "skipped"; reason: "not_due" | "already_settled" | "disputed" }
  | { status: "settled"; vendorReleased: Rupiah; depositReturned: Rupiah };

/** Stable per-line key, so a retry (or a second hourly run) collides instead of paying twice. */
export function vendorReleaseKey(orderLineId: string): string {
  return `vendor_release:${orderLineId}`;
}

/**
 * Close out one order line: `returned -> completed`, releasing the vendor's money and the
 * renter's deposit in ONE ledger transaction.
 *
 * Merged on purpose (review C4). Plan §10 lists `release-vendor-funds` and
 * `release-deposit` as separate jobs even though §7.2 gives them the identical trigger;
 * run separately, one can succeed while the other lags, leaving an order half-settled —
 * deposit back with the renter while the vendor's cut is still frozen, or the reverse.
 * One transaction makes that state unrepresentable.
 *
 * ## Why it is safe to run every hour, forever (review C2)
 *
 * Releasing money used to change nothing that the selection query looked at, so a line
 * that qualified at 10:00 still qualified at 11:00 and got paid again — and again. Two
 * independent guards now stop that:
 *
 * 1. `settled_at IS NULL` in the guarded UPDATE, so the second run selects nothing.
 * 2. `ledger_transaction.idempotency_key` UNIQUE, so even if a concurrent run slips past
 *    the first guard the insert fails with `23505` and the whole transaction rolls back.
 *
 * The second is what actually makes it safe — the first only makes it quiet.
 */
export async function doSettleOrderLine(
  tx: Tx,
  input: { orderLineId: string; now?: Date },
): Promise<SettlementResult> {
  const now = input.now ?? new Date();

  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
  if (!line) throw new NotFoundError("orderLine", input.orderLineId);

  if (line.settledAt) return { status: "skipped", reason: "already_settled" };
  // A dispute moves the line to `disputed`, so it is no longer `returned` and the guarded
  // UPDATE below would miss it anyway — reported explicitly for a clearer job log.
  if (line.status === "disputed") return { status: "skipped", reason: "disputed" };
  if (line.status !== "returned") return { status: "skipped", reason: "not_due" };
  if (!line.disputeWindowEndsAt || line.disputeWindowEndsAt > now) {
    return { status: "skipped", reason: "not_due" };
  }
  /**
   * §7.2's release condition spelled out in full: window closed AND no live claim.
   *
   * The status check above already implies this — `doOpenDispute` moves the line to
   * `disputed` in the same transaction that inserts the row, so an open dispute and a
   * `returned` line cannot coexist. Checking anyway is the same belt-and-braces choice
   * A7/A8/D1 made elsewhere: the invariant is argued, but this is money, and a future
   * caller that inserts a dispute without the transition would otherwise get funds released
   * out from under it.
   */
  if (await hasOpenDispute(tx, input.orderLineId)) {
    return { status: "skipped", reason: "disputed" };
  }

  const moved = await tx
    .update(orderLine)
    .set({ status: "completed", settledAt: now, updatedAt: now })
    .where(
      and(
        eq(orderLine.id, input.orderLineId),
        eq(orderLine.status, "returned"),
        isNull(orderLine.settledAt),
        lte(orderLine.disputeWindowEndsAt, now),
      ),
    )
    .returning({ id: orderLine.id });
  if (moved.length === 0) return { status: "skipped", reason: "already_settled" };

  await tx.insert(orderLineStatusHistory).values({
    orderLineId: input.orderLineId,
    fromStatus: "returned",
    toStatus: "completed",
    reason: "settled",
  });

  const obligations = lineObligations({
    orderLineId: line.id,
    storeId: line.storeId,
    rentSubtotal: line.rentSubtotal,
    renterFee: line.renterFee,
    vendorFee: line.vendorFee,
    depositTotal: line.depositTotal,
    deliveryFee: line.deliveryFee,
    promoDiscount: line.promoDiscount,
    promoDiscountBornByPlatform: line.promoDiscountBornByPlatform,
  });

  // `vendor_pending` is store-scoped so it cannot be read per line — take the amount from
  // the frozen snapshot. `deposit_held` IS line-scoped, so read the account itself: that
  // stays correct even if something earlier moved part of it.
  const vendorReleased = -obligations.vendorPending;
  const depositRaw = await accountBalance(tx, "deposit_held", line.id);
  const depositReturned = -depositRaw;

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  await postLedgerTransaction(tx, {
    kind: "settlement_release",
    orderId: line.orderId,
    orderLineId: line.id,
    idempotencyKey: vendorReleaseKey(line.id),
    description: "Settlement: vendor funds + deposit released",
    entries: [
      // Obligation moves from the frozen bucket to the withdrawable one.
      { kind: "vendor_pending", scopeId: line.storeId, amount: vendorReleased },
      { kind: "vendor_available", scopeId: line.storeId, amount: -vendorReleased },
      // Deposit stops being held and becomes the renter's spendable balance (§7.2).
      { kind: "deposit_held", scopeId: line.id, amount: depositReturned },
      { kind: "renter_balance", scopeId: orderRow.renterId, amount: -depositReturned },
    ],
  });

  // P2.1 — the deposit coming back can clear an outstanding late-fee debt.
  await settleDebtFromBalance(tx, orderRow.renterId);

  // The promo redemption becomes final only now. It used to be consumed by
  // `inspectAndFinish`, but C1(a) moved `completed` here, and "final" has to mean the same
  // instant for the promo as it does for the money (review C2's usage lifecycle).
  await maybeConsumeOrderPromo(tx, line.id);

  return { status: "settled", vendorReleased, depositReturned };
}

export async function settleOrderLine(
  db: Database,
  input: { orderLineId: string; now?: Date },
): Promise<SettlementResult> {
  try {
    return await withSerializableRetry(db, (tx) => doSettleOrderLine(tx, input));
  } catch (error) {
    // The idempotency key collided — another runner already settled this line.
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      return { status: "skipped", reason: "already_settled" };
    }
    throw error;
  }
}

/** Lines whose dispute window has closed and that are still waiting to be settled. */
export async function findSettleableOrderLines(
  executor: Executor,
  now: Date,
  limit = 200,
): Promise<string[]> {
  const rows = await executor
    .select({ id: orderLine.id })
    .from(orderLine)
    .where(
      and(
        eq(orderLine.status, "returned"),
        isNull(orderLine.settledAt),
        lte(orderLine.disputeWindowEndsAt, now),
      ),
    )
    .limit(limit);

  return rows.map((row) => row.id);
}

/** Vendor money that is released and withdrawable. Positive = we owe the store this much. */
export async function vendorAvailableBalance(
  executor: Executor,
  storeId: string,
): Promise<Rupiah> {
  return -(await accountBalance(executor, "vendor_available", storeId));
}

export async function vendorPendingBalance(executor: Executor, storeId: string): Promise<Rupiah> {
  return -(await accountBalance(executor, "vendor_pending", storeId));
}

export { sql, inArray };
