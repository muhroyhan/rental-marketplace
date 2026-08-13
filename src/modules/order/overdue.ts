import { and, eq, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { debtClaim } from "@/db/schema/payment";
import { NotFoundError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";
import { jakartaDateString } from "@/lib/time";
import { fromRangeLiteral } from "@/modules/availability/period";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { withSerializableRetry } from "@/modules/availability/service";
import { postLedgerTransaction } from "@/modules/ledger/service";

/**
 * One day late costs one more day of rent, at the rate frozen on the order line.
 *
 * The manual never puts a number on the late fee (plan §10 only says `overdue-handler`
 * applies one), so this follows the same convention plan §8 uses for its own gaps: state
 * the assumption explicitly rather than invent a silent constant. Charging the frozen
 * daily rate is the defensible default — the renter still has the item, so they keep
 * paying for it — and it needs no new configuration to be correct.
 */
export function lateFeeForDay(line: { unitPrice: Rupiah; qty: number }): Rupiah {
  return line.unitPrice * BigInt(line.qty);
}

/** One key per line per Jakarta calendar day — recurs daily, never twice in a day (review F1). */
export function lateFeeKey(orderLineId: string, now: Date): string {
  return `late_fee:${orderLineId}:${jakartaDateString(now)}`;
}

export type LateFeeResult =
  | { status: "charged"; amount: Rupiah }
  | { status: "skipped"; reason: "already_charged_today" | "not_overdue" };

/**
 * Charge one day of late fee for an order line still `renting` past its period end.
 *
 * Idempotent per Jakarta day via `ledger_transaction.idempotency_key` (review F1). The key
 * must use the JAKARTA date, not UTC: a UTC key rolls over at 07:00 WIB, so a fee charged
 * at 09:00 WIB and retried later the same local day would look like a new day and charge
 * again.
 *
 * The fee pushes the renter's balance negative, which is exactly the state plan §7.2
 * describes — so the matching `debt_claim` is opened here too, otherwise the debt exists
 * in the ledger but nothing would ever collect it at the next checkout (review E1's
 * materialisation rule).
 */
export async function doChargeLateFee(
  tx: Tx,
  input: { orderLineId: string; now?: Date },
): Promise<LateFeeResult> {
  const now = input.now ?? new Date();

  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, input.orderLineId));
  if (!line) throw new NotFoundError("orderLine", input.orderLineId);
  if (line.status !== "renting") return { status: "skipped", reason: "not_overdue" };

  const period = fromRangeLiteral(line.period);
  if (period.end > now) return { status: "skipped", reason: "not_overdue" };

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  const amount = lateFeeForDay(line);
  if (amount <= 0n) return { status: "skipped", reason: "not_overdue" };

  const vendorCut = amount - (amount * BigInt(Math.round(line.vendorFeeRate * 100))) / 100n;
  const platformCut = amount - vendorCut;

  await postLedgerTransaction(tx, {
    kind: "adjustment",
    orderId: line.orderId,
    orderLineId: line.id,
    idempotencyKey: lateFeeKey(line.id, now),
    description: `Late fee ${jakartaDateString(now)}`,
    entries: [
      // Positive on a liability account = the renter now owes US (see the sign convention
      // in modules/ledger/service).
      { kind: "renter_balance", scopeId: orderRow.renterId, amount },
      { kind: "vendor_pending", scopeId: line.storeId, amount: -vendorCut },
      { kind: "platform_revenue", scopeId: null, amount: -platformCut },
    ],
  });

  await openOrGrowDebtClaim(tx, orderRow.renterId, amount);

  return { status: "charged", amount };
}

/**
 * Keep the renter's single open `debt_claim` in step with what they now owe.
 *
 * The partial unique index allows at most one open claim per user (review E1), so this
 * grows the existing one rather than inserting a second.
 */
async function openOrGrowDebtClaim(tx: Tx, userId: string, amount: Rupiah): Promise<void> {
  const grown = await tx
    .update(debtClaim)
    .set({ amount: sql`${debtClaim.amount} + ${amount}` })
    .where(and(eq(debtClaim.userId, userId), eq(debtClaim.state, "outstanding")))
    .returning({ id: debtClaim.id });
  if (grown.length > 0) return;

  // An `attached` claim belongs to a checkout in flight; leave it alone and let the next
  // run pick this up once that checkout resolves.
  const attached = await tx
    .select({ id: debtClaim.id })
    .from(debtClaim)
    .where(and(eq(debtClaim.userId, userId), eq(debtClaim.state, "attached")));
  if (attached.length > 0) return;

  await tx.insert(debtClaim).values({ userId, amount, state: "outstanding" });
}

export async function chargeLateFee(
  db: Database,
  input: { orderLineId: string; now?: Date },
): Promise<LateFeeResult> {
  try {
    return await withSerializableRetry(db, (tx) => doChargeLateFee(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      return { status: "skipped", reason: "already_charged_today" };
    }
    throw error;
  }
}

/** Lines still `renting` after their rental period ended. */
export async function findOverdueOrderLines(
  executor: Executor,
  now: Date,
  limit = 200,
): Promise<string[]> {
  const rows = await executor
    .select({ id: orderLine.id })
    .from(orderLine)
    .where(and(eq(orderLine.status, "renting"), sql`upper(${orderLine.period}) <= ${now.toISOString()}`))
    .limit(limit);

  return rows.map((row) => row.id);
}
