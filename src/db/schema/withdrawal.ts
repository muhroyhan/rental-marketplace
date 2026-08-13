import { pgTable, text, timestamp, bigint, pgEnum, index } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";
import { user, userBankInfo } from "./identity";


/**
 * Fase 11 — withdrawal & payout (plan §2, §7.2, §11).
 *
 * Both sides of the book withdraw: a renter cashes out Platform Balance, a vendor cashes out
 * `vendor_available`. One table, one `scope` discriminator — the money lives in different
 * ledger accounts but the payout lifecycle is identical, and two tables would mean two
 * reconciliation jobs to keep in step.
 */
export const withdrawalScopeEnum = pgEnum("withdrawal_scope", ["renter", "vendor"]);

/**
 * K2/P1.2 — the lifecycle, and why it has this shape.
 *
 * `pending`    committed BEFORE the provider is called, so `withdrawal_request.id` exists to
 *              be the provider's idempotency key. Funds are ALREADY moved to the reserved
 *              account at this point (P3.2) — the debit and the balance check must share one
 *              transaction or the check means nothing.
 * `processing` the provider accepted it. Awaiting the outcome.
 * `paid`       confirmed out. Reserved funds become `platform_cash`.
 * `failed`     confirmed NOT out. Reserved funds go back to the withdrawable account.
 * `cancelled`  never reached the provider at all.
 *
 * There is deliberately no state meaning "timed out" (P1.4). A timeout is not an outcome:
 * the request stays `processing`, holding the funds, until the webhook or
 * `reconcile-withdrawals` establishes what actually happened. Inventing a state for "we do
 * not know" would tempt a caller into releasing money on it.
 */
export const withdrawalStateEnum = pgEnum("withdrawal_state", [
  "pending",
  "processing",
  "paid",
  "failed",
  "cancelled",
]);

export const withdrawalRequest = pgTable(
  "withdrawal_request",
  {
    /**
     * Also the idempotency key sent to the payout provider (P1.2). It exists — and is
     * committed — before any provider call, so every retry of that call carries the same key.
     */
    id: text("id").primaryKey().$defaultFn(createId),
    scope: withdrawalScopeEnum("scope").notNull(),
    /** `user.id` for a renter withdrawal, `store.id` for a vendor one. */
    scopeId: text("scope_id").notNull(),
    /** Who asked. For a vendor withdrawal this is the store owner, not the store. */
    requestedByUserId: text("requested_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    state: withdrawalStateEnum("state").notNull().default("pending"),
    /** Where the money goes. Frozen by FK — editing bank details later cannot redirect an in-flight payout. */
    bankInfoId: text("bank_info_id")
      .notNull()
      .references(() => userBankInfo.id, { onDelete: "restrict" }),
    /** The provider's own handle, once it has given us one. */
    providerReference: text("provider_reference"),
    /** Why it ended up `failed`, verbatim from the provider where possible. */
    failureReason: text("failure_reason"),
    /** When the provider was first called — the clock `reconcile-withdrawals` measures against. */
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("withdrawal_request_scope_idx").on(table.scope, table.scopeId, table.state),
    index("withdrawal_request_state_idx").on(table.state, table.dispatchedAt),
  ],
);

/**
 * Who caused a transition (review Q2.3).
 *
 * `system` is the request's own lifecycle (`requested`, `dispatched`); `job` is
 * `reconcile-withdrawals`; `admin` is a human on `/admin/withdrawals`, and only that one
 * carries an `actor_id`. Without this a manual mark-paid — the single most sensitive button
 * in the ops surface — was indistinguishable from the cron doing it.
 */
export const withdrawalActorKindEnum = pgEnum("withdrawal_actor_kind", ["system", "job", "admin"]);

/** K4 — every state change, so a `processing` request that hung has a readable history. */
export const withdrawalHistory = pgTable(
  "withdrawal_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    withdrawalRequestId: text("withdrawal_request_id")
      .notNull()
      .references(() => withdrawalRequest.id, { onDelete: "cascade" }),
    /**
     * The state the request was ACTUALLY in, read under `FOR UPDATE` in the same transaction
     * as the write (review Q2.2). This used to be hardcoded `'processing'` while the guard
     * accepted `pending` too, so a request that never dispatched still recorded a
     * `processing -> paid` transition that never happened.
     */
    fromState: withdrawalStateEnum("from_state"),
    toState: withdrawalStateEnum("to_state").notNull(),
    reason: text("reason"),
    actorKind: withdrawalActorKindEnum("actor_kind").notNull().default("system"),
    /** Set only when `actor_kind = 'admin'`. */
    actorId: text("actor_id").references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("withdrawal_history_request_idx").on(table.withdrawalRequestId)],
);

/** Referenced so a vendor withdrawal's `scopeId` is checkable against a real store. */

