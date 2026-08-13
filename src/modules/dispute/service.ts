import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Database, Executor, Tx } from "@/db/executor";
import { order, orderLine, orderLineStatusHistory } from "@/db/schema/order";
import { store, item } from "@/db/schema/catalog";
import { user } from "@/db/schema/identity";
import { assertIsAdmin, recordAuditLog } from "@/modules/admin/service";
import {
  dispute,
  disputeMessage,
  disputeStatusHistory,
  depositSettlement,
} from "@/db/schema/dispute";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import type { Rupiah } from "@/lib/money";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { withSerializableRetry } from "@/modules/availability/service";
import { accountBalance, postLedgerTransaction } from "@/modules/ledger/service";
import { settleDebtFromBalance } from "@/modules/payment/debt";
import { lineObligations, mergeEntries } from "@/modules/order/policy";
import { maybeConsumeOrderPromo } from "@/modules/order/service";
import {
  notifyDisputeMessage,
  notifyDisputeOpened,
  notifyDisputeResolved,
} from "@/modules/notification/events";
import { computeDepositSplit, type DepositSplit } from "./policy";

/**
 * Fase 10 — dispute and deposit settlement (plan §7.2, §9, §11).
 *
 * ## Opening a dispute moves no money
 *
 * §7.2 says a dispute "freezes" `vendor_pending` and `deposit_held`. That is a description
 * of an outcome, not an instruction to post entries: both amounts are ALREADY sitting in
 * those accounts, put there by the payment capture. Freezing them means not releasing them,
 * and `settle-completed-orders` only ever releases lines whose status is `returned` — so
 * moving the line to `disputed` IS the freeze. Posting a ledger transaction here would move
 * money sideways for no reason and give the resolution two places to unwind.
 *
 * The freeze is therefore PER LINE (Fase 10 decision 1), which is also the only shape the
 * settlement job can express: it selects and guards per line, so a store's other lines
 * settle on time no matter what one disputed line is doing.
 */

/** Both sides may open one (decision 4) — the vendor's damage claim is §7.2's main driver. */
export type DisputeOpenerRole = "renter" | "vendor";

type OrderLineRow = typeof orderLine.$inferSelect;

/**
 * Who is this user to this order line — renter, vendor, or nobody.
 *
 * Exported and widened from `Tx` to `Executor` for the READ side (audit U1.7): the order
 * pages have to decide what to show before any mutation exists to hang the check off. It
 * only ever selects, so it is safe under either handle.
 *
 * Widened rather than copied on purpose. "Is this person a party to this line?" is one
 * rule; a second implementation for reads is exactly how a read path ends up disagreeing
 * with the write path it is supposed to be previewing.
 */
export async function loadLineForParty(
  tx: Executor,
  orderLineId: string,
  userId: string,
): Promise<{ line: OrderLineRow; role: DisputeOpenerRole; renterId: string }> {
  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  if (orderRow.renterId === userId) {
    return { line, role: "renter", renterId: orderRow.renterId };
  }

  const [storeRow] = await tx
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, line.storeId));
  if (storeRow?.ownerId === userId) {
    return { line, role: "vendor", renterId: orderRow.renterId };
  }

  throw new UnauthorizedError("Order line ini bukan milik renter maupun vendor tersebut");
}

export type OpenDisputeResult = { disputeId: string; role: DisputeOpenerRole };

/**
 * Raise a claim on a returned line.
 *
 * Two guards, and the DB enforces both halves of the second. The status transition is a
 * guarded UPDATE from `returned` (so a line the settlement job completed a millisecond ago
 * is refused, not silently re-opened), and `dispute_one_open_per_line` — the partial unique
 * index — makes "one live dispute per line" true rather than merely intended.
 *
 * The deadline is `order_line.dispute_window_ends_at`, the SAME column
 * `settle-completed-orders` keys off. Deriving a second window here is exactly the drift
 * review D2 (Fase 5) removed by making one column the single source of a deadline.
 */
export async function doOpenDispute(
  tx: Tx,
  input: {
    orderLineId: string;
    openedByUserId: string;
    reason: string;
    claimAmount?: Rupiah;
    now?: Date;
  },
): Promise<OpenDisputeResult> {
  const now = input.now ?? new Date();
  const { line, role } = await loadLineForParty(tx, input.orderLineId, input.openedByUserId);

  if (line.status !== "returned") {
    throw new ConflictError(`Dispute hanya bisa dibuka dari status 'returned' (sekarang '${line.status}')`);
  }
  if (!line.disputeWindowEndsAt || line.disputeWindowEndsAt <= now) {
    throw new ConflictError("Jendela dispute untuk order line ini sudah tertutup");
  }

  const moved = await tx
    .update(orderLine)
    .set({ status: "disputed", updatedAt: now })
    .where(and(eq(orderLine.id, input.orderLineId), eq(orderLine.status, "returned")))
    .returning({ id: orderLine.id });
  if (moved.length === 0) {
    // Settlement (or another opener) won the race in the gap. Its guarded UPDATE and ours
    // cannot both succeed, which is the entire point.
    throw new ConflictError("Order line sudah tidak dalam status 'returned'");
  }

  await tx.insert(orderLineStatusHistory).values({
    orderLineId: input.orderLineId,
    fromStatus: "returned",
    toStatus: "disputed",
    reason: "dispute_opened",
  });

  const [row] = await tx
    .insert(dispute)
    .values({
      orderLineId: input.orderLineId,
      openedByUserId: input.openedByUserId,
      openedByRole: role,
      reason: input.reason,
      claimAmount: input.claimAmount ?? 0n,
    })
    .returning({ id: dispute.id });

  await tx.insert(disputeStatusHistory).values({
    disputeId: row.id,
    fromState: null,
    toState: "open",
    reason: "dispute_opened",
  });

  return { disputeId: row.id, role };
}

export async function openDispute(
  db: Database,
  input: {
    orderLineId: string;
    openedByUserId: string;
    reason: string;
    claimAmount?: Rupiah;
    now?: Date;
  },
): Promise<OpenDisputeResult> {
  let result: OpenDisputeResult;
  try {
    result = await withSerializableRetry(db, (tx) => doOpenDispute(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Sudah ada dispute yang terbuka untuk order line ini");
    }
    throw error;
  }

  // AFTER the commit, never inside (audit U1.12). `withSerializableRetry` re-runs its
  // closure on `40001`, so a send in there would go out once per attempt — and the WhatsApp
  // leg is a paid network call. Best-effort by design: see `modules/notification/events.ts`.
  await notifyDisputeOpened(db, {
    disputeId: result.disputeId,
    orderLineId: input.orderLineId,
    openedByUserId: input.openedByUserId,
  });

  return result;
}

export async function addDisputeMessage(
  db: Database,
  input: { disputeId: string; senderUserId: string; body: string },
): Promise<string> {
  const { messageId, orderLineId } = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(dispute).where(eq(dispute.id, input.disputeId));
    if (!row) throw new NotFoundError("dispute", input.disputeId);
    if (row.state !== "open") throw new ConflictError("Dispute ini sudah ditutup");

    // Participation is the same test as opening: renter or vendor of the line.
    await loadLineForParty(tx, row.orderLineId, input.senderUserId);

    const [message] = await tx
      .insert(disputeMessage)
      .values({ disputeId: input.disputeId, senderUserId: input.senderUserId, body: input.body })
      .returning({ id: disputeMessage.id });
    return { messageId: message.id, orderLineId: row.orderLineId };
  });

  await notifyDisputeMessage(db, { messageId, orderLineId, senderUserId: input.senderUserId });

  return messageId;
}

/**
 * The opener backs out. No money was ever moved, so nothing unwinds — the line simply goes
 * back to `returned` and `settle-completed-orders` picks it up on its next run (its window
 * has usually already passed, so that is immediate).
 */
export async function withdrawDispute(
  db: Database,
  input: { disputeId: string; userId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();

  await withSerializableRetry(db, async (tx) => {
    const [row] = await tx.select().from(dispute).where(eq(dispute.id, input.disputeId));
    if (!row) throw new NotFoundError("dispute", input.disputeId);
    if (row.openedByUserId !== input.userId) {
      throw new UnauthorizedError("Hanya pembuka dispute yang bisa menariknya");
    }

    const closed = await tx
      .update(dispute)
      .set({ state: "withdrawn", updatedAt: now })
      .where(and(eq(dispute.id, input.disputeId), eq(dispute.state, "open")))
      .returning({ id: dispute.id });
    if (closed.length === 0) throw new ConflictError("Dispute ini sudah ditutup");

    await tx.insert(disputeStatusHistory).values({
      disputeId: input.disputeId,
      fromState: "open",
      toState: "withdrawn",
      reason: "withdrawn_by_opener",
    });

    const moved = await tx
      .update(orderLine)
      .set({ status: "returned", updatedAt: now })
      .where(and(eq(orderLine.id, row.orderLineId), eq(orderLine.status, "disputed")))
      .returning({ id: orderLine.id });

    if (moved.length > 0) {
      await tx.insert(orderLineStatusHistory).values({
        orderLineId: row.orderLineId,
        fromStatus: "disputed",
        toStatus: "returned",
        reason: "dispute_withdrawn",
      });
    }
  });
}

/**
 * Two awards, two funding sources, never one signed number — see `computeDepositSplit`.
 * A vendor's damage claim is paid out of the deposit; a renter's compensation claim out of
 * this line's vendor money. Most disputes set exactly one of them.
 */
export type ResolveDisputeInput = {
  disputeId: string;
  adminId: string;
  /** Damage/loss to the vendor, funded by the renter's deposit. */
  awardToVendor?: Rupiah;
  /** Compensation to the renter, funded by this line's vendor money (§7.2). */
  awardToRenter?: Rupiah;
  note?: string;
  now?: Date;
};

export type ResolveDisputeResult = DepositSplit & { disputeId: string; orderLineId: string };

/** Stable per-dispute key: a retry collides on the UNIQUE index instead of splitting twice. */
export function disputeResolutionKey(disputeId: string): string {
  return `dispute_resolution:${disputeId}`;
}

/**
 * What the admin is about to decide, priced against the CURRENT ledger (review Q1.3).
 *
 * The cap in `computeDepositSplit` is structural — an award above its funding source is
 * silently clamped and the remainder recorded as `unrecovered*`. Correct as bookkeeping, and
 * invisible to the person clicking the button: a 1,000,000,000 award came back as a 500,000
 * payout with no complaint. This runs the exact same maths against the exact same inputs the
 * commit will use, so the form can show what will really happen before anything moves.
 *
 * Read-only by construction — it takes an `Executor` and posts nothing.
 */
export type DepositSplitPreview = DepositSplit & {
  depositHeld: Rupiah;
  vendorReleasable: Rupiah;
};

export async function previewDepositSplit(
  executor: Executor,
  input: { disputeId: string; awardToVendor?: Rupiah; awardToRenter?: Rupiah },
): Promise<DepositSplitPreview> {
  const [disputeRow] = await executor
    .select({ orderLineId: dispute.orderLineId })
    .from(dispute)
    .where(eq(dispute.id, input.disputeId));
  if (!disputeRow) throw new NotFoundError("dispute", input.disputeId);

  const [line] = await executor
    .select()
    .from(orderLine)
    .where(eq(orderLine.id, disputeRow.orderLineId));
  if (!line) throw new NotFoundError("orderLine", disputeRow.orderLineId);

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

  const depositHeld = -(await accountBalance(executor, "deposit_held", line.id));
  const vendorReleasable = -obligations.vendorPending;

  const split = computeDepositSplit({
    depositHeld,
    vendorReleasable,
    awardToVendor: input.awardToVendor ?? 0n,
    awardToRenter: input.awardToRenter ?? 0n,
  });

  return { ...split, depositHeld, vendorReleasable };
}

/**
 * Admin resolves: split the deposit, take any excess out of this line's vendor money, AND
 * settle the line — one transaction, one ledger transaction, one final status.
 *
 * ## Why this settles the line itself instead of handing it back (decision 2)
 *
 * `doSettleOrderLine` computes the vendor's release from the line's FROZEN snapshot
 * (`lineObligations`), not from `vendor_pending` — it has to, because that account is
 * store-scoped and cannot be read per line. Correct for an undisputed line, and wrong for a
 * resolved one: it would release the full checkout figure and hand straight back the
 * deduction this resolution just took. Routing `disputed -> returned -> completed` would
 * therefore need settlement to learn about deductions. Settling here, and stamping
 * `settled_at`, means the job's own guard (`settled_at IS NULL`) already excludes the line —
 * no second write path to keep in agreement with this one.
 *
 * The deposit is read from `deposit_held` (line-scoped, so exact) while the vendor's
 * releasable amount comes from the frozen snapshot — the same asymmetry, and for the same
 * reason, as `doSettleOrderLine`.
 */
export async function doResolveDispute(
  tx: Tx,
  input: ResolveDisputeInput,
): Promise<ResolveDisputeResult> {
  const now = input.now ?? new Date();

  await assertIsAdmin(tx, input.adminId, "Hanya admin yang bisa memutuskan dispute");

  const claimed = await tx
    .update(dispute)
    .set({ state: "resolved", resolvedByAdminId: input.adminId, resolvedAt: now, updatedAt: now })
    .where(and(eq(dispute.id, input.disputeId), eq(dispute.state, "open")))
    .returning({ id: dispute.id, orderLineId: dispute.orderLineId });
  if (claimed.length === 0) throw new ConflictError("Dispute ini sudah ditutup");

  const orderLineId = claimed[0].orderLineId;

  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);
  if (line.settledAt) throw new ConflictError("Order line ini sudah disettle");

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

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

  const depositHeld = -(await accountBalance(tx, "deposit_held", line.id));
  const split = computeDepositSplit({
    depositHeld,
    vendorReleasable: -obligations.vendorPending,
    awardToVendor: input.awardToVendor ?? 0n,
    awardToRenter: input.awardToRenter ?? 0n,
  });

  const moved = await tx
    .update(orderLine)
    .set({ status: "completed", settledAt: now, updatedAt: now })
    .where(and(eq(orderLine.id, orderLineId), eq(orderLine.status, "disputed")))
    .returning({ id: orderLine.id });
  if (moved.length === 0) throw new ConflictError("Order line sudah tidak dalam status 'disputed'");

  await tx.insert(orderLineStatusHistory).values({
    orderLineId,
    fromStatus: "disputed",
    toStatus: "completed",
    reason: "dispute_resolved",
  });

  await tx.insert(disputeStatusHistory).values({
    disputeId: input.disputeId,
    fromState: "open",
    toState: "resolved",
    reason: "resolved_by_admin",
  });

  await tx.insert(depositSettlement).values({
    disputeId: input.disputeId,
    orderLineId,
    depositToVendor: split.depositToVendor,
    depositToRenter: split.depositToRenter,
    vendorDeduction: split.vendorDeduction,
    unrecoveredVendorClaim: split.unrecoveredVendorClaim,
    unrecoveredRenterClaim: split.unrecoveredRenterClaim,
    decidedByAdminId: input.adminId,
    note: input.note,
  });

  /**
   * One zero-sum transaction. Reading the legs top to bottom:
   *  - the held deposit stops being held and lands in two places;
   *  - this line's vendor money leaves `vendor_pending` entirely, split between what the
   *    vendor actually receives and what the renter is compensated with.
   * The DEFERRABLE sum-zero trigger judges it at COMMIT; the arithmetic is proven in
   * `policy.test.ts` rather than argued here.
   */
  await postLedgerTransaction(tx, {
    kind: "dispute_resolution",
    orderId: line.orderId,
    orderLineId: line.id,
    idempotencyKey: disputeResolutionKey(input.disputeId),
    description: `Dispute resolved: deposit split + settlement`,
    entries: mergeEntries([
      { kind: "deposit_held", scopeId: line.id, amount: depositHeld },
      { kind: "renter_balance", scopeId: orderRow.renterId, amount: -split.depositToRenter },
      { kind: "vendor_available", scopeId: line.storeId, amount: -split.depositToVendor },

      { kind: "vendor_pending", scopeId: line.storeId, amount: -obligations.vendorPending },
      { kind: "vendor_available", scopeId: line.storeId, amount: -split.vendorReleasedNet },
      { kind: "renter_balance", scopeId: orderRow.renterId, amount: -split.vendorDeduction },
    ]),
  });

  // P2.1 — a deposit refund or renter compensation can clear an outstanding debt.
  await settleDebtFromBalance(tx, orderRow.renterId);

  await maybeConsumeOrderPromo(tx, line.id);

  /**
   * Review Q1.4 — this moves money and was the only admin action absent from `/admin/audit-log`
   * (`banUser`, `adminReviewKyc` and `unpublishItem` all record one). Inside the transaction, so
   * a resolution can never exist without its accountability row.
   */
  await recordAuditLog(tx, {
    actorId: input.adminId,
    action: "dispute.resolve",
    targetType: "dispute",
    targetId: input.disputeId,
    metadata: {
      orderLineId,
      awardToVendor: String(input.awardToVendor ?? 0n),
      awardToRenter: String(input.awardToRenter ?? 0n),
      depositToVendor: String(split.depositToVendor),
      depositToRenter: String(split.depositToRenter),
      vendorDeduction: String(split.vendorDeduction),
      unrecoveredVendorClaim: String(split.unrecoveredVendorClaim),
      unrecoveredRenterClaim: String(split.unrecoveredRenterClaim),
      note: input.note,
    },
  });

  return { ...split, disputeId: input.disputeId, orderLineId };
}

export async function resolveDispute(
  db: Database,
  input: ResolveDisputeInput,
): Promise<ResolveDisputeResult> {
  let result: ResolveDisputeResult;
  try {
    result = await withSerializableRetry(db, (tx) => doResolveDispute(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Dispute ini sudah diselesaikan");
    }
    throw error;
  }

  // Both sides, because neither of them caused this and both just had money move.
  await notifyDisputeResolved(db, {
    disputeId: result.disputeId,
    orderLineId: result.orderLineId,
  });

  return result;
}

/** Is there a live claim on this line? Used by the settlement job's own guard. */
export async function hasOpenDispute(executor: Executor, orderLineId: string): Promise<boolean> {
  const rows = await executor
    .select({ id: dispute.id })
    .from(dispute)
    .where(and(eq(dispute.orderLineId, orderLineId), eq(dispute.state, "open")));
  return rows.length > 0;
}

/** `(admin)/dashboard` — a count, not the full queue, so the glance number is cheap. */
export async function countOpenDisputes(executor: Executor): Promise<number> {
  const [row] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(dispute)
    .where(eq(dispute.state, "open"));
  return row?.total ?? 0;
}

export type DepositSettlementRow = {
  id: string;
  orderId: string;
  orderLineId: string;
  itemName: string;
  depositToVendor: Rupiah;
  depositToRenter: Rupiah;
  vendorDeduction: Rupiah;
  unrecoveredVendorClaim: Rupiah;
  unrecoveredRenterClaim: Rupiah;
  decidedByAdminId: string;
  note: string | null;
  createdAt: Date;
};

/**
 * `(admin)/deposits` — §7.2's "Deposit History", every resolution an admin has made.
 *
 * `orderLineId` (audit U1.13) is the filter the party-facing read needs: one line's own
 * settlement, not its whole order's. Added to the existing predicate list rather than a
 * second query, so the admin history and the party view can never compute the split two
 * different ways.
 */
export async function listDepositSettlements(
  executor: Executor,
  input: { orderId?: string; orderLineId?: string; from?: Date; to?: Date; limit?: number } = {},
): Promise<DepositSettlementRow[]> {
  const conditions = [];
  if (input.orderId) conditions.push(eq(orderLine.orderId, input.orderId));
  if (input.orderLineId) conditions.push(eq(depositSettlement.orderLineId, input.orderLineId));
  if (input.from) conditions.push(sql`${depositSettlement.createdAt} >= ${input.from.toISOString()}`);
  if (input.to) conditions.push(sql`${depositSettlement.createdAt} <= ${input.to.toISOString()}`);

  const rows = await executor
    .select({
      id: depositSettlement.id,
      orderId: orderLine.orderId,
      orderLineId: depositSettlement.orderLineId,
      itemName: item.name,
      depositToVendor: depositSettlement.depositToVendor,
      depositToRenter: depositSettlement.depositToRenter,
      vendorDeduction: depositSettlement.vendorDeduction,
      unrecoveredVendorClaim: depositSettlement.unrecoveredVendorClaim,
      unrecoveredRenterClaim: depositSettlement.unrecoveredRenterClaim,
      decidedByAdminId: depositSettlement.decidedByAdminId,
      note: depositSettlement.note,
      createdAt: depositSettlement.createdAt,
    })
    .from(depositSettlement)
    .innerJoin(orderLine, eq(depositSettlement.orderLineId, orderLine.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(sql`${depositSettlement.createdAt} DESC`)
    .limit(input.limit ?? 50);

  return rows;
}

/**
 * One line's deposit split, for whichever PARTY it belongs to (audit U1.13).
 *
 * Before this, a resolved dispute's split — how much deposit went to which side, what
 * (if anything) went unrecovered — existed only in `/admin/deposits`. The renter and vendor
 * it actually happened to had no way to see it; `DisputePanel` could show that a claim was
 * "Selesai" and nothing about what that meant in rupiah.
 *
 * Authorization is `loadLineForParty`, same as `getDisputeThreadForParty` — a stranger gets
 * `UnauthorizedError`, not a quiet `null` that could be mistaken for "not settled yet".
 *
 * Reads the COMMITTED row `doResolveDispute` wrote, never re-runs `computeDepositSplit`.
 * `previewDepositSplit` exists for the admin's dry run against LIVE balances before
 * deciding; once a dispute is resolved the only honest number is what was actually posted.
 */
export async function getDepositSettlementForLine(
  executor: Executor,
  input: { orderLineId: string; userId: string },
): Promise<DepositSettlementRow | null> {
  await loadLineForParty(executor, input.orderLineId, input.userId);
  const [row] = await listDepositSettlements(executor, { orderLineId: input.orderLineId, limit: 1 });
  return row ?? null;
}

export async function getDispute(executor: Executor, disputeId: string) {
  const [row] = await executor.select().from(dispute).where(eq(dispute.id, disputeId));
  return row ?? null;
}

export async function listDisputeMessages(executor: Executor, disputeId: string) {
  return executor
    .select()
    .from(disputeMessage)
    .where(eq(disputeMessage.disputeId, disputeId))
    .orderBy(disputeMessage.createdAt);
}

export type PartyDisputeThread = {
  id: string;
  state: "open" | "resolved" | "withdrawn";
  openedByUserId: string;
  openedByRole: DisputeOpenerRole;
  reason: string;
  claimAmount: Rupiah;
  createdAt: Date;
  /**
   * The viewer's own relation to the line, so the UI knows which side it is drawing.
   *
   * No resolution NOTE here: it lives on `deposit_settlement`, and surfacing the settlement
   * to the parties is audit U1.13 — a separate finding with its own money-shaped decisions.
   * This thread reports that a claim was resolved, not how the deposit was split.
   */
  viewerRole: DisputeOpenerRole;
  viewerOpenedIt: boolean;
  messages: {
    id: string;
    body: string;
    senderUserId: string;
    senderName: string;
    senderIsViewer: boolean;
    createdAt: Date;
  }[];
};

/**
 * The whole claim as one PARTY sees it (audit U1.7).
 *
 * Before this, `getDispute` and `listDisputeMessages` had no production caller at all:
 * renter and vendor could open a claim through `/api/v1/disputes` and then had no way to
 * read its state, its outcome, or a single reply — only `/admin/disputes/[id]` could.
 *
 * Authorization is `loadLineForParty` on the LINE, the same call `doOpenDispute` and
 * `addDisputeMessage` make, so read access and write access cannot drift apart. It throws
 * `UnauthorizedError` for a stranger rather than returning `null`: "not yours" and "does
 * not exist" are different answers, and the caller here already had to know the line id.
 *
 * Returns the newest dispute for the line, including closed ones — a renter whose claim was
 * resolved last week still needs to see what the outcome was.
 */
export async function getDisputeThreadForParty(
  executor: Executor,
  input: { orderLineId: string; userId: string },
): Promise<PartyDisputeThread | null> {
  const { role } = await loadLineForParty(executor, input.orderLineId, input.userId);

  const [row] = await executor
    .select()
    .from(dispute)
    .where(eq(dispute.orderLineId, input.orderLineId))
    .orderBy(sql`${dispute.createdAt} DESC`)
    .limit(1);
  if (!row) return null;

  const messages = await executor
    .select({
      id: disputeMessage.id,
      body: disputeMessage.body,
      senderUserId: disputeMessage.senderUserId,
      senderName: user.name,
      createdAt: disputeMessage.createdAt,
    })
    .from(disputeMessage)
    .leftJoin(user, eq(disputeMessage.senderUserId, user.id))
    .where(eq(disputeMessage.disputeId, row.id))
    .orderBy(disputeMessage.createdAt);

  return {
    id: row.id,
    state: row.state,
    openedByUserId: row.openedByUserId,
    openedByRole: row.openedByRole,
    reason: row.reason,
    claimAmount: row.claimAmount,
    createdAt: row.createdAt,
    viewerRole: role,
    viewerOpenedIt: row.openedByUserId === input.userId,
    messages: messages.map((message) => ({
      id: message.id,
      body: message.body,
      senderUserId: message.senderUserId,
      // An admin resolving a claim also posts here; `leftJoin` keeps the row if the sender
      // is somehow missing rather than dropping the message out of the thread.
      senderName: message.senderName ?? "Pengguna",
      senderIsViewer: message.senderUserId === input.userId,
      createdAt: message.createdAt,
    })),
  };
}

/** Admin resolution-centre queue: every live claim, oldest first. */
export async function listOpenDisputes(executor: Executor, limit = 100) {
  return executor
    .select()
    .from(dispute)
    .where(inArray(dispute.state, ["open"]))
    .orderBy(dispute.createdAt)
    .limit(limit);
}

export type AdminDisputeSummary = {
  id: string;
  state: "open" | "resolved" | "withdrawn";
  orderLineId: string;
  orderId: string;
  itemName: string;
  storeName: string;
  openedByRole: DisputeOpenerRole;
  reason: string;
  claimAmount: Rupiah;
  createdAt: Date;
  resolvedAt: Date | null;
};

/**
 * `/admin/disputes` — the queue with enough context to triage without opening each one.
 *
 * Oldest first for `open` (a claim waiting is the thing to act on), newest first once
 * resolved — same reasoning as any other worklist: pending is a queue, history is a log.
 */
export async function listDisputesForAdmin(
  executor: Executor,
  input: { state?: "open" | "resolved" | "withdrawn"; limit?: number } = {},
): Promise<AdminDisputeSummary[]> {
  const rows = await executor
    .select({
      id: dispute.id,
      state: dispute.state,
      orderLineId: dispute.orderLineId,
      orderId: orderLine.orderId,
      itemName: item.name,
      storeName: store.name,
      openedByRole: dispute.openedByRole,
      reason: dispute.reason,
      claimAmount: dispute.claimAmount,
      createdAt: dispute.createdAt,
      resolvedAt: dispute.resolvedAt,
    })
    .from(dispute)
    .innerJoin(orderLine, eq(dispute.orderLineId, orderLine.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .where(input.state ? eq(dispute.state, input.state) : undefined)
    .orderBy(input.state === "open" ? dispute.createdAt : sql`${dispute.createdAt} DESC`)
    .limit(input.limit ?? 100);

  return rows;
}

export type AdminDisputeDetail = AdminDisputeSummary & {
  openedByUserId: string;
  openedByName: string;
  renterId: string;
  renterName: string;
  lineStatus: string;
  resolvedByAdminId: string | null;
  messages: { id: string; senderUserId: string; senderName: string; body: string; createdAt: Date }[];
};

export async function getDisputeForAdmin(
  executor: Executor,
  disputeId: string,
): Promise<AdminDisputeDetail | null> {
  const opener = alias(user, "opener");
  const renter = alias(user, "renter");

  const [row] = await executor
    .select({
      id: dispute.id,
      state: dispute.state,
      orderLineId: dispute.orderLineId,
      orderId: orderLine.orderId,
      itemName: item.name,
      storeName: store.name,
      openedByRole: dispute.openedByRole,
      openedByUserId: dispute.openedByUserId,
      openedByName: opener.name,
      renterId: order.renterId,
      renterName: renter.name,
      reason: dispute.reason,
      claimAmount: dispute.claimAmount,
      lineStatus: orderLine.status,
      createdAt: dispute.createdAt,
      resolvedAt: dispute.resolvedAt,
      resolvedByAdminId: dispute.resolvedByAdminId,
    })
    .from(dispute)
    .innerJoin(orderLine, eq(dispute.orderLineId, orderLine.id))
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .innerJoin(item, eq(orderLine.itemId, item.id))
    .innerJoin(store, eq(orderLine.storeId, store.id))
    .innerJoin(opener, eq(dispute.openedByUserId, opener.id))
    .innerJoin(renter, eq(order.renterId, renter.id))
    .where(eq(dispute.id, disputeId));
  if (!row) return null;

  const sender = alias(user, "sender");
  const messages = await executor
    .select({
      id: disputeMessage.id,
      senderUserId: disputeMessage.senderUserId,
      senderName: sender.name,
      body: disputeMessage.body,
      createdAt: disputeMessage.createdAt,
    })
    .from(disputeMessage)
    .innerJoin(sender, eq(disputeMessage.senderUserId, sender.id))
    .where(eq(disputeMessage.disputeId, disputeId))
    .orderBy(disputeMessage.createdAt);

  return { ...row, messages };
}


