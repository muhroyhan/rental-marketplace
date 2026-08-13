import { pgTable, text, timestamp, bigint, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";

/** Account kinds from plan §7.2. Scoped accounts carry the subject id in `scope_id`. */
export const ledgerAccountKindEnum = pgEnum("ledger_account_kind", [
  "platform_cash",
  "renter_balance",
  /**
   * H5 / review C1. Balance earmarked for an in-flight checkout: no longer spendable and
   * not withdrawable, but NOT yet converted into platform cash either. A gateway timeout
   * is an unknown outcome, not a failure, so the money waits here until the outcome is
   * certain instead of being debited (double-credit) or refunded (free money).
   */
  "renter_balance_reserved",
  "vendor_pending",
  "vendor_available",
  /**
   * K1/P1.1 — the vendor's mirror of `renter_balance_reserved`.
   *
   * A payout is the one operation in this system we cannot undo ourselves, so its funds need
   * somewhere to sit while the outcome is unknown: no longer withdrawable (a second request
   * must not see them) but not yet gone either (a failure must be able to hand them back).
   * Without it a withdrawal has to either debit optimistically — losing the money if the
   * process dies mid-call — or debit afterwards, leaving the balance intact during the call
   * so a concurrent request sees funds that are already committed.
   */
  "vendor_available_reserved",
  "deposit_held",
  "platform_revenue",
  "promo_expense",
  "courier_payable",
]);

/**
 * What a group of entries represents. `debt_settlement` is deliberately its own kind
 * (review E2): paying off a negative renter balance rides along in the same checkout
 * payment but is NOT part of the order. If it were folded into the order, a later
 * "100% refund" would return the debt repayment too and hand the renter free money
 * they could farm by repeatedly checking out and cancelling.
 */
export const ledgerTransactionKindEnum = pgEnum("ledger_transaction_kind", [
  "payment_capture",
  /**
   * The two halves of C1's balance hold. They are their own kinds rather than being
   * folded into `adjustment` so the audit trail actually says what happened — an
   * earmarked balance and a manual correction are not the same event.
   */
  "balance_hold",
  "balance_release",
  "debt_settlement",
  "refund",
  "settlement_release",
  "deposit_release",
  "deposit_split",
  "withdrawal",
  /**
   * Fase 9. Their own kinds rather than `payment_capture`/`refund` because a reschedule
   * difference is neither: it is not the order's original capture, and a shortening credit
   * is not a cancellation refund — `refund` reverses a PERCENTAGE of a line's obligations,
   * while this moves an exact rupiah amount (D5). Keeping them distinct also means the
   * settlement and dispute queries that filter on `kind` do not silently absorb them.
   */
  "reschedule_topup",
  "reschedule_credit",
  /**
   * Fase 10. The admin's deposit split AND the settlement of the line it belongs to, in one
   * transaction (`deposit_split` alone would describe only half of what moves). Opening a
   * dispute posts NOTHING: the money is already sitting in `vendor_pending`/`deposit_held`,
   * so "freezing" it means not releasing it, which the line's own status already achieves.
   */
  "dispute_resolution",
  "adjustment",
]);

export const ledgerAccount = pgTable(
  "ledger_account",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    kind: ledgerAccountKindEnum("kind").notNull(),
    /** userId / storeId / orderLineId for scoped accounts; null for singletons. */
    scopeId: text("scope_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("ledger_account_kind_scope_unique").on(table.kind, table.scopeId)],
);

/** Grouping key. `SUM(entry.amount)` across one transaction must be exactly 0 (plan §7.2). */
export const ledgerTransaction = pgTable(
  "ledger_transaction",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    kind: ledgerTransactionKindEnum("kind").notNull(),
    orderId: text("order_id"),
    orderLineId: text("order_line_id"),
    description: text("description"),
    /**
     * Makes a money-moving job safe to run twice (review C2/F1).
     *
     * Nullable on purpose: interactive paths (checkout capture, refund on decline) are
     * already guarded by the state machine and do not need one. Jobs DO — a scheduled
     * release has no state change of its own to guard it, so without this key
     * `release-vendor-funds` re-releases the same money on every hourly run, not merely
     * on retry. Postgres allows unlimited NULLs under a UNIQUE index, so the two worlds
     * coexist under one constraint.
     *
     * Keys are `{action}:{scope}[:{period}]`, e.g. `vendor_release:{orderLineId}` for a
     * once-ever action and `late_fee:{orderLineId}:{YYYY-MM-DD Jakarta}` for one that
     * legitimately recurs daily.
     */
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("ledger_transaction_order_idx").on(table.orderId),
    index("ledger_transaction_order_line_idx").on(table.orderLineId),
    uniqueIndex("ledger_transaction_idempotency_key_unique").on(table.idempotencyKey),
  ],
);

export const ledgerEntry = pgTable(
  "ledger_entry",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    ledgerTransactionId: text("ledger_transaction_id")
      .notNull()
      .references(() => ledgerTransaction.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => ledgerAccount.id, { onDelete: "restrict" }),
    /** Signed integer rupiah. Positive = credit into the account, negative = debit out. */
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("ledger_entry_transaction_idx").on(table.ledgerTransactionId),
    index("ledger_entry_account_idx").on(table.accountId),
  ],
);
