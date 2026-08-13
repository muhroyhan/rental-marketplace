import { and, eq, inArray, lte, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { store } from "@/db/schema/catalog";
import { user, userBankInfo } from "@/db/schema/identity";
import { debtClaim } from "@/db/schema/payment";
import { withdrawalHistory, withdrawalRequest, withdrawalStateEnum } from "@/db/schema/withdrawal";
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { assertIsAdmin, recordAuditLog } from "@/modules/admin/service";
import type { Rupiah } from "@/lib/money";
import { addMinutes } from "@/lib/time";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { withSerializableRetry } from "@/modules/availability/service";
import { accountBalance, postLedgerTransaction, renterSpendableBalance } from "@/modules/ledger/service";
import { vendorAvailableBalance } from "@/modules/order/settlement";
import { notifyWithdrawalFailed } from "@/modules/notification/events";
import {
  getDefaultPayoutProvider,
  PayoutRejectedError,
  PayoutTimeoutError,
  type PayoutProvider,
} from "@/integrations/payout/provider";

/**
 * Fase 11 — withdrawal (plan §2, §7.2, §11).
 *
 * ## Three steps, and why they cannot be two (review P1.3)
 *
 * 1. ONE serializable transaction: validate the balance, move the funds to the reserved
 *    account, insert `withdrawal_request(pending)`. Commits.
 * 2. The provider is called OUTSIDE any transaction.
 * 3. A short second transaction records the reference and moves to `processing`.
 *
 * Step 2 must not sit inside step 1. `withSerializableRetry` re-executes its closure from the
 * top on `40001` — and step 1 deliberately provokes `40001` under contention (see below), so
 * a provider call inside it would disburse once per attempt. A double charge can be refunded;
 * a double payout cannot.
 *
 * ## Why the debit must share the transaction with the check (review P3.1/P3.2)
 *
 * A balance is `SUM(ledger_entry.amount)` — an aggregate with no row to lock. Two concurrent
 * requests that only READ it and write elsewhere produce no rw-antidependency, so SSI sees no
 * conflict and admits both. Proven: two SERIALIZABLE transactions checking a balance that
 * funds exactly one withdrawal both succeeded. Once the transaction also WRITES the ledger it
 * both reads, SSI aborts the loser with `40001` and the retry re-reads a balance that has
 * already shrunk. The debit is not bookkeeping tidiness — it is what makes the check mean
 * anything.
 */

export type WithdrawalScope = "renter" | "vendor";

/** How long a `processing` request may sit before `reconcile-withdrawals` chases it. */
export const RECONCILE_AFTER_MINUTES = 15;

/** Where this scope's withdrawable money lives, and where it waits while in flight (K1). */
function accountsFor(scope: WithdrawalScope) {
  return scope === "renter"
    ? ({ available: "renter_balance", reserved: "renter_balance_reserved" } as const)
    : ({ available: "vendor_available", reserved: "vendor_available_reserved" } as const);
}

export async function withdrawableBalance(
  executor: Executor,
  scope: WithdrawalScope,
  scopeId: string,
): Promise<Rupiah> {
  return scope === "renter"
    ? renterSpendableBalance(executor, scopeId)
    : vendorAvailableBalance(executor, scopeId);
}

/**
 * Ownership + the §7.2 debt gate (review P2.4).
 *
 * Two conditions, not one. A positive balance is not enough on its own: an `attached` debt
 * claim belongs to a checkout already in flight that has counted on it, and paying the money
 * out from under that checkout would leave it unable to collect. After P2.1 an `outstanding`
 * claim also implies a negative balance, so that arm is belt-and-braces — kept because this
 * is money leaving the system and the invariant is worth re-checking where it is cheap.
 */
async function assertMayWithdraw(
  tx: Tx,
  input: { scope: WithdrawalScope; scopeId: string; userId: string },
): Promise<void> {
  if (input.scope === "vendor") {
    const [storeRow] = await tx
      .select({ ownerId: store.ownerId })
      .from(store)
      .where(eq(store.id, input.scopeId));
    if (!storeRow) throw new NotFoundError("store", input.scopeId);
    if (storeRow.ownerId !== input.userId) {
      throw new UnauthorizedError("Toko ini bukan milik pengguna tersebut");
    }
  } else if (input.scopeId !== input.userId) {
    throw new UnauthorizedError("Saldo ini bukan milik pengguna tersebut");
  }

  const blocking = await blockingDebt(tx, input.userId);
  if (blocking !== null) {
    throw new ConflictError(
      `Tidak bisa menarik dana selama masih ada tagihan tertunggak (${blocking})`,
    );
  }
}

/**
 * The debt that blocks a withdrawal, or `null`.
 *
 * Extracted so the withdrawal PAGE can explain the block before the user fills in a form
 * that would only be refused (audit U1.8/U1.16), while `assertMayWithdraw` keeps enforcing
 * it. One predicate, two callers — a page that decided this for itself would be the second
 * definition of "may withdraw", and the two would drift.
 */
export async function blockingDebt(executor: Executor, userId: string): Promise<Rupiah | null> {
  const debts = await executor
    .select({ amount: debtClaim.amount })
    .from(debtClaim)
    .where(and(eq(debtClaim.userId, userId), inArray(debtClaim.state, ["outstanding", "attached"])));
  return debts[0]?.amount ?? null;
}

export type RequestWithdrawalResult = { withdrawalRequestId: string; amount: Rupiah };

/**
 * STEP 1 — validate, reserve, record. All in one serializable transaction; no I/O.
 *
 * Assumes the caller owns the transaction.
 */
export async function doRequestWithdrawal(
  tx: Tx,
  input: {
    scope: WithdrawalScope;
    scopeId: string;
    userId: string;
    amount: Rupiah;
    bankInfoId: string;
    now?: Date;
  },
): Promise<RequestWithdrawalResult> {
  const now = input.now ?? new Date();
  if (input.amount <= 0n) throw new ValidationError("Jumlah penarikan harus lebih dari nol");

  await assertMayWithdraw(tx, input);

  const [bank] = await tx
    .select({ id: userBankInfo.id, userId: userBankInfo.userId })
    .from(userBankInfo)
    .where(eq(userBankInfo.id, input.bankInfoId));
  if (!bank) throw new NotFoundError("userBankInfo", input.bankInfoId);
  if (bank.userId !== input.userId) {
    throw new UnauthorizedError("Rekening tujuan bukan milik pengguna tersebut");
  }

  const available = await withdrawableBalance(tx, input.scope, input.scopeId);
  if (available < input.amount) {
    throw new ConflictError(`Saldo tidak cukup: tersedia ${available}, diminta ${input.amount}`);
  }

  const [row] = await tx
    .insert(withdrawalRequest)
    .values({
      scope: input.scope,
      scopeId: input.scopeId,
      requestedByUserId: input.userId,
      amount: input.amount,
      bankInfoId: input.bankInfoId,
      state: "pending",
    })
    .returning({ id: withdrawalRequest.id });

  await tx.insert(withdrawalHistory).values({
    withdrawalRequestId: row.id,
    fromState: null,
    toState: "pending",
    reason: "requested",
  });

  /**
   * The debit that makes the check above real (P3.2). Moving the money out of the
   * withdrawable account is what creates the rw-antidependency SSI needs to see; without it
   * two concurrent requests both pass the check and both insert.
   */
  const accounts = accountsFor(input.scope);
  await postLedgerTransaction(tx, {
    kind: "withdrawal",
    idempotencyKey: `withdrawal_reserve:${row.id}`,
    description: `Withdrawal reserved (${input.scope})`,
    entries: [
      { kind: accounts.available, scopeId: input.scopeId, amount: input.amount },
      { kind: accounts.reserved, scopeId: input.scopeId, amount: -input.amount },
    ],
  });

  void now;
  return { withdrawalRequestId: row.id, amount: input.amount };
}

export async function requestWithdrawal(
  db: Database,
  input: {
    scope: WithdrawalScope;
    scopeId: string;
    userId: string;
    amount: Rupiah;
    bankInfoId: string;
    now?: Date;
  },
): Promise<RequestWithdrawalResult> {
  try {
    return await withSerializableRetry(db, (tx) => doRequestWithdrawal(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Sudah ada penarikan yang sedang diproses untuk saldo ini");
    }
    throw error;
  }
}

export type DispatchResult =
  | { state: "processing"; reference: string }
  | { state: "pending"; reason: "timeout" }
  | { state: "failed"; reason: string };

/**
 * STEPS 2 and 3 — call the provider, then record what it said. Never inside a transaction.
 *
 * `withdrawal_request.id` is the idempotency key (P1.2). It was committed by step 1, so a
 * re-dispatch after a crash carries the same key and the provider collapses it into the
 * disbursement it already made.
 *
 * A timeout leaves the request `pending` with the funds still reserved (P1.4). Neither
 * released nor re-sent by this function — `reconcile-withdrawals` establishes the truth. A
 * rejection is a definite "no money moved", so the reservation is unwound here.
 */
export async function dispatchWithdrawal(
  db: Database,
  withdrawalRequestId: string,
  provider: PayoutProvider = getDefaultPayoutProvider(),
  options: { now?: Date; actor?: WithdrawalActor } = {},
): Promise<DispatchResult> {
  const now = options.now ?? new Date();
  const actor = options.actor ?? SYSTEM_ACTOR;
  /**
   * Review R2.5 — this reaches an external payout provider, so who triggered it is part of
   * the record, not an afterthought. An admin re-dispatching by hand must prove they are one
   * (same gate as settling); the automatic path stays `system`.
   */
  await assertActorMaySettle(db, actor);

  const [request] = await db
    .select()
    .from(withdrawalRequest)
    .where(eq(withdrawalRequest.id, withdrawalRequestId));
  if (!request) throw new NotFoundError("withdrawalRequest", withdrawalRequestId);
  if (request.state !== "pending") {
    throw new ConflictError(`Withdrawal tidak dalam status 'pending' (sekarang '${request.state}')`);
  }

  const [bank] = await db
    .select()
    .from(userBankInfo)
    .where(eq(userBankInfo.id, request.bankInfoId));
  if (!bank) throw new NotFoundError("userBankInfo", request.bankInfoId);

  try {
    const result = await provider.createPayout({
      idempotencyKey: request.id,
      amount: request.amount,
      bankName: bank.bankName,
      accountNumber: bank.accountNumber,
      accountHolderName: bank.accountHolderName,
    });

    await db.transaction(async (tx) => {
      const moved = await tx
        .update(withdrawalRequest)
        .set({
          state: "processing",
          providerReference: result.reference,
          dispatchedAt: now,
          updatedAt: now,
        })
        .where(and(eq(withdrawalRequest.id, request.id), eq(withdrawalRequest.state, "pending")))
        .returning({ id: withdrawalRequest.id });
      if (moved.length === 0) return;

      await tx.insert(withdrawalHistory).values({
        withdrawalRequestId: request.id,
        fromState: "pending",
        toState: "processing",
        reason: "dispatched",
        ...actorColumns(actor),
      });
    });

    return { state: "processing", reference: result.reference };
  } catch (error) {
    if (error instanceof PayoutTimeoutError) {
      /**
       * Unknown, not failed. The request stays `pending` and the funds stay reserved, so
       * neither outcome is foreclosed: reconciliation can still find a completed transfer,
       * and nobody can withdraw the same money in the meantime. `dispatched_at` IS stamped —
       * the clock starts when we first spoke to the provider, not when we heard back, or a
       * timed-out request would never become old enough to reconcile.
       */
      await db
        .update(withdrawalRequest)
        .set({ dispatchedAt: request.dispatchedAt ?? now, updatedAt: now })
        .where(eq(withdrawalRequest.id, request.id));
      return { state: "pending", reason: "timeout" };
    }

    if (error instanceof PayoutRejectedError) {
      // The provider refused — that verdict is the provider's, not the dispatcher's, so the
      // resulting failure is attributed to the system rather than to whoever pressed dispatch.
      await failWithdrawal(db, { withdrawalRequestId: request.id, reason: error.message, now });
      return { state: "failed", reason: error.message };
    }

    throw error;
  }
}

/**
 * Who caused a transition (review Q2.3).
 *
 * `system` is the request's own lifecycle, `job` is `reconcile-withdrawals`, `admin` is a
 * human on `/admin/withdrawals` — and only that last one carries an id, which is why this is a
 * discriminated union rather than an optional `adminId` that would leave "job" and "system"
 * indistinguishable.
 */
export type WithdrawalActor = { kind: "system" | "job" } | { kind: "admin"; adminId: string };

const SYSTEM_ACTOR: WithdrawalActor = { kind: "system" };

function actorColumns(actor: WithdrawalActor) {
  return {
    actorKind: actor.kind,
    actorId: actor.kind === "admin" ? actor.adminId : null,
  } as const;
}

/**
 * Review R2.4 — an actor claiming `kind: "admin"` must prove it.
 *
 * `adminId` was written straight into `withdrawal_history.actor_id` and `audit_log` with no
 * check; the FK only proved the id belonged to *a* user, not an admin. Same shape as Q1.1 in
 * dispute, and the same reasoning applies twice over here because these two functions are the
 * ones that move real money out of the platform.
 */
async function assertActorMaySettle(executor: Executor, actor: WithdrawalActor): Promise<void> {
  if (actor.kind !== "admin") return;
  await assertIsAdmin(executor, actor.adminId, "Hanya admin yang bisa menyelesaikan penarikan");
}

/**
 * The state this request is REALLY in, locked for the rest of the transaction (review Q2.2).
 *
 * The guarded UPDATE below accepts `pending` or `processing`, but history used to record a
 * hardcoded `from_state: 'processing'` for both — so a request that timed out on dispatch and
 * never left `pending` still produced a `processing -> paid` row describing a transition that
 * never happened. `FOR UPDATE` (not a plain read) because the value is about to be written
 * down as fact: without the lock a concurrent transition could change it between the read and
 * the UPDATE, and the row would be wrong in a new way.
 */
async function lockCurrentState(
  tx: Tx,
  withdrawalRequestId: string,
): Promise<(typeof withdrawalStateEnum.enumValues)[number] | null> {
  const [row] = await tx
    .select({ state: withdrawalRequest.state })
    .from(withdrawalRequest)
    .where(eq(withdrawalRequest.id, withdrawalRequestId))
    .for("update");
  return row?.state ?? null;
}

/** Confirmed out: the reservation becomes real cash leaving the platform. */
export async function doMarkWithdrawalPaid(
  tx: Tx,
  input: { withdrawalRequestId: string; now?: Date; actor?: WithdrawalActor },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const actor = input.actor ?? SYSTEM_ACTOR;
  await assertActorMaySettle(tx, actor);

  const fromState = await lockCurrentState(tx, input.withdrawalRequestId);
  if (fromState === null) throw new NotFoundError("withdrawalRequest", input.withdrawalRequestId);

  const moved = await tx
    .update(withdrawalRequest)
    .set({ state: "paid", settledAt: now, updatedAt: now })
    .where(
      and(
        eq(withdrawalRequest.id, input.withdrawalRequestId),
        inArray(withdrawalRequest.state, ["pending", "processing"]),
      ),
    )
    .returning({
      id: withdrawalRequest.id,
      scope: withdrawalRequest.scope,
      scopeId: withdrawalRequest.scopeId,
      amount: withdrawalRequest.amount,
    });
  if (moved.length === 0) return false;

  const request = moved[0];
  await tx.insert(withdrawalHistory).values({
    withdrawalRequestId: request.id,
    fromState,
    toState: "paid",
    reason: "provider_confirmed",
    ...actorColumns(actor),
  });

  if (actor.kind === "admin") {
    await recordAuditLog(tx, {
      actorId: actor.adminId,
      action: "withdrawal.mark_paid",
      targetType: "withdrawalRequest",
      targetId: request.id,
      metadata: { fromState, amount: String(request.amount), scope: request.scope },
    });
  }

  const accounts = accountsFor(request.scope);
  await postLedgerTransaction(tx, {
    kind: "withdrawal",
    // Guarded state + this key: a replayed webhook and a reconcile run cannot both pay out.
    idempotencyKey: `withdrawal_paid:${request.id}`,
    description: `Withdrawal paid (${request.scope})`,
    entries: [
      { kind: accounts.reserved, scopeId: request.scopeId, amount: request.amount },
      { kind: "platform_cash", scopeId: null, amount: -request.amount },
    ],
  });

  return true;
}

export async function markWithdrawalPaid(
  db: Database,
  input: { withdrawalRequestId: string; now?: Date; actor?: WithdrawalActor },
): Promise<boolean> {
  try {
    return await withSerializableRetry(db, (tx) => doMarkWithdrawalPaid(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) return false;
    throw error;
  }
}

/** Confirmed NOT out: the reservation goes back to where it came from. */
export async function doFailWithdrawal(
  tx: Tx,
  input: { withdrawalRequestId: string; reason: string; now?: Date; actor?: WithdrawalActor },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const actor = input.actor ?? SYSTEM_ACTOR;
  await assertActorMaySettle(tx, actor);

  const fromState = await lockCurrentState(tx, input.withdrawalRequestId);
  if (fromState === null) throw new NotFoundError("withdrawalRequest", input.withdrawalRequestId);

  const moved = await tx
    .update(withdrawalRequest)
    .set({ state: "failed", failureReason: input.reason, settledAt: now, updatedAt: now })
    .where(
      and(
        eq(withdrawalRequest.id, input.withdrawalRequestId),
        inArray(withdrawalRequest.state, ["pending", "processing"]),
      ),
    )
    .returning({
      id: withdrawalRequest.id,
      scope: withdrawalRequest.scope,
      scopeId: withdrawalRequest.scopeId,
      amount: withdrawalRequest.amount,
    });
  if (moved.length === 0) return false;

  const request = moved[0];
  await tx.insert(withdrawalHistory).values({
    withdrawalRequestId: request.id,
    fromState,
    toState: "failed",
    reason: input.reason,
    ...actorColumns(actor),
  });

  if (actor.kind === "admin") {
    await recordAuditLog(tx, {
      actorId: actor.adminId,
      action: "withdrawal.fail",
      targetType: "withdrawalRequest",
      targetId: request.id,
      metadata: { fromState, amount: String(request.amount), scope: request.scope, reason: input.reason },
    });
  }

  const accounts = accountsFor(request.scope);
  await postLedgerTransaction(tx, {
    kind: "withdrawal",
    idempotencyKey: `withdrawal_failed:${request.id}`,
    description: `Withdrawal failed (${request.scope}): ${input.reason}`,
    entries: [
      { kind: accounts.reserved, scopeId: request.scopeId, amount: request.amount },
      { kind: accounts.available, scopeId: request.scopeId, amount: -request.amount },
    ],
  });

  return true;
}

export async function failWithdrawal(
  db: Database,
  input: { withdrawalRequestId: string; reason: string; now?: Date; actor?: WithdrawalActor },
): Promise<boolean> {
  let failed: boolean;
  try {
    failed = await withSerializableRetry(db, (tx) => doFailWithdrawal(tx, input));
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) return false;
    throw error;
  }

  /**
   * Only on a real transition (audit U1.12). `doFailWithdrawal` returns `false` when the
   * guarded UPDATE matched nothing — the request was already terminal — and notifying then
   * would tell someone their payout just failed because a second reconcile run raced the
   * first.
   *
   * Read AFTER the commit rather than returned from the transaction: the row now holds the
   * failure exactly as the user will see it on `/vendor/withdrawals`, so the message and
   * the page cannot disagree.
   */
  if (failed) {
    const request = await getWithdrawal(db, input.withdrawalRequestId);
    if (request) {
      await notifyWithdrawalFailed(db, {
        withdrawalRequestId: request.id,
        requestedByUserId: request.requestedByUserId,
        scope: request.scope,
        amount: request.amount,
        reason: input.reason,
      });
    }
  }

  return failed;
}

/**
 * The job that closes requests nobody heard back about (review P1.5).
 *
 * Without it a single lost webhook — or a timeout that never resolved — freezes a vendor's
 * money indefinitely with no alarm. Idempotent twice over: `getPayoutStatus` is a read, and
 * both terminal paths are guarded by state AND an idempotency key, so a second run over the
 * same request moves nothing.
 *
 * ## Only a positive verdict moves money (review Q2.1)
 *
 * `pending` and `unknown` both leave the request exactly as it is. Those are correct
 * non-answers, not failures to be cleaned up — and treating `unknown` as a failure is
 * precisely the bug this guard exists for: `getDefaultPayoutProvider()` returns a fresh
 * in-memory mock whose status map is empty, so a healthy `processing` withdrawal came back
 * "failed" on the next hourly run and had its funds reversed.
 *
 * `trustMockFailures` is the second lock on the same door. A mock has no authority to unwind
 * real money, so its `failed` verdict is ignored unless a caller opts in explicitly — which
 * only the tests covering provider-confirmed failure do. The default (`false`) is what the
 * cron runs with.
 */
export async function reconcileWithdrawals(
  db: Database,
  provider: PayoutProvider = getDefaultPayoutProvider(),
  options: {
    now?: Date;
    olderThanMinutes?: number;
    limit?: number;
    /** Test-only escape hatch: let a mock's `failed` verdict actually fail the request. */
    trustMockFailures?: boolean;
  } = {},
): Promise<{ examined: number; paid: number; failed: number }> {
  const now = options.now ?? new Date();
  const cutoff = addMinutes(now, -(options.olderThanMinutes ?? RECONCILE_AFTER_MINUTES));

  const stale = await db
    .select({
      id: withdrawalRequest.id,
      providerReference: withdrawalRequest.providerReference,
      state: withdrawalRequest.state,
    })
    .from(withdrawalRequest)
    .where(
      and(
        inArray(withdrawalRequest.state, ["pending", "processing"]),
        lte(withdrawalRequest.dispatchedAt, cutoff),
      ),
    )
    .limit(options.limit ?? 100);

  let paid = 0;
  let failed = 0;

  /** A mock cannot authorise real money leaving or returning — see the doc comment. */
  const mayFail = provider.name !== "mock" || options.trustMockFailures === true;

  for (const row of stale) {
    /**
     * No reference means the provider never told us one — a timeout on the very first call.
     * The idempotency key is the request id itself, so asking about it is still meaningful:
     * a real provider looks up by the key it was given. The mock does the same.
     */
    const reference = row.providerReference ?? `mock-payout-${row.id}`;
    const status = await provider.getPayoutStatus(reference);

    if (status === "paid") {
      if (await markWithdrawalPaid(db, { withdrawalRequestId: row.id, now, actor: { kind: "job" } })) {
        paid += 1;
      }
    } else if (status === "failed" && mayFail) {
      if (
        await failWithdrawal(db, {
          withdrawalRequestId: row.id,
          reason: "provider melaporkan gagal saat rekonsiliasi",
          now,
          actor: { kind: "job" },
        })
      ) {
        failed += 1;
      }
    }
    // `pending`/`unknown` -> leave it. Neither is a verdict, and a request left alone can
    // still be settled later; one wrongly failed has already moved money.
  }

  return { examined: stale.length, paid, failed };
}

export async function getWithdrawal(executor: Executor, id: string) {
  const [row] = await executor.select().from(withdrawalRequest).where(eq(withdrawalRequest.id, id));
  return row ?? null;
}

/** `(admin)/dashboard` — a glance count across every scope, not the ops queue itself (out of this bucket). */
export async function countPendingWithdrawals(executor: Executor): Promise<number> {
  const [row] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(withdrawalRequest)
    .where(inArray(withdrawalRequest.state, ["pending", "processing"]));
  return row?.total ?? 0;
}

export type AdminWithdrawalRow = {
  id: string;
  scope: WithdrawalScope;
  scopeId: string;
  state: (typeof withdrawalStateEnum.enumValues)[number];
  amount: Rupiah;
  requestedByUserId: string;
  requestedByName: string;
  bankName: string;
  accountNumber: string;
  accountHolderName: string;
  providerReference: string | null;
  failureReason: string | null;
  dispatchedAt: Date | null;
  settledAt: Date | null;
  createdAt: Date;
};

/**
 * `/admin/withdrawals` — the ops queue across every scope.
 *
 * Bank details are joined in because the whole point of the manual mark-paid button is that a
 * human just made this transfer by hand and needs to confirm it against the destination they
 * used. Ordering puts the oldest in-flight request first: the one most likely to be stuck.
 */
export async function listWithdrawalsForAdmin(
  executor: Executor,
  input: { state?: (typeof withdrawalStateEnum.enumValues)[number]; limit?: number } = {},
): Promise<AdminWithdrawalRow[]> {
  return executor
    .select({
      id: withdrawalRequest.id,
      scope: withdrawalRequest.scope,
      scopeId: withdrawalRequest.scopeId,
      state: withdrawalRequest.state,
      amount: withdrawalRequest.amount,
      requestedByUserId: withdrawalRequest.requestedByUserId,
      requestedByName: user.name,
      bankName: userBankInfo.bankName,
      accountNumber: userBankInfo.accountNumber,
      accountHolderName: userBankInfo.accountHolderName,
      providerReference: withdrawalRequest.providerReference,
      failureReason: withdrawalRequest.failureReason,
      dispatchedAt: withdrawalRequest.dispatchedAt,
      settledAt: withdrawalRequest.settledAt,
      createdAt: withdrawalRequest.createdAt,
    })
    .from(withdrawalRequest)
    .innerJoin(user, eq(withdrawalRequest.requestedByUserId, user.id))
    .innerJoin(userBankInfo, eq(withdrawalRequest.bankInfoId, userBankInfo.id))
    .where(input.state ? eq(withdrawalRequest.state, input.state) : undefined)
    .orderBy(withdrawalRequest.createdAt)
    .limit(input.limit ?? 100);
}

/** The transition trail for one request, including who caused each step (Q2.3). */
export async function listWithdrawalHistory(executor: Executor, withdrawalRequestId: string) {
  return executor
    .select()
    .from(withdrawalHistory)
    .where(eq(withdrawalHistory.withdrawalRequestId, withdrawalRequestId))
    .orderBy(withdrawalHistory.createdAt);
}

export async function listWithdrawals(
  executor: Executor,
  input: { scope: WithdrawalScope; scopeId: string; limit?: number },
) {
  return executor
    .select()
    .from(withdrawalRequest)
    .where(
      and(eq(withdrawalRequest.scope, input.scope), eq(withdrawalRequest.scopeId, input.scopeId)),
    )
    .orderBy(withdrawalRequest.createdAt)
    .limit(input.limit ?? 50);
}

/** Reserved-but-not-yet-settled, for a dashboard that should not show it as spendable. */
export async function reservedBalance(
  executor: Executor,
  scope: WithdrawalScope,
  scopeId: string,
): Promise<Rupiah> {
  return -(await accountBalance(executor, accountsFor(scope).reserved, scopeId));
}
