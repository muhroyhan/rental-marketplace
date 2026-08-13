import { pgTable, text, timestamp, integer, bigint, pgEnum, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";
import { order, orderLine } from "./order";
import { store, item } from "./catalog";

/**
 * Fase 10 — dispute, deposit settlement, review (plan §4, §7.2, §9, §11, §12).
 */

/** Who raised it. Both sides may (Fase 10 decision 4) — the vendor's damage claim is §7.2's main driver. */
export const disputeOpenerRoleEnum = pgEnum("dispute_opener_role", ["renter", "vendor"]);

/**
 * `open` -> `resolved` is the only path that moves money. `withdrawn` is the opener
 * backing out; both terminal states hand the line back to settlement.
 */
export const disputeStateEnum = pgEnum("dispute_state", ["open", "resolved", "withdrawn"]);

export const dispute = pgTable(
  "dispute",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    openedByUserId: text("opened_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    openedByRole: disputeOpenerRoleEnum("opened_by_role").notNull(),
    state: disputeStateEnum("state").notNull().default("open"),
    reason: text("reason").notNull(),
    /**
     * What the opener says they are owed. Advisory only — the admin decides the actual
     * split in `deposit_settlement`, and nothing reads this as money.
     */
    claimAmount: bigint("claim_amount", { mode: "bigint" }).notNull().default(sql`0`),
    /**
     * FK added in review Q1.1. It was plain `text`, so a fabricated id persisted happily —
     * probed with `"ghost-user-does-not-exist"` and it stuck. The service now asserts the
     * actor is an admin; this constraint is the half that survives a caller bypassing it.
     */
    resolvedByAdminId: text("resolved_by_admin_id").references(() => user.id, {
      onDelete: "restrict",
    }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("dispute_line_state_idx").on(table.orderLineId, table.state)],
);

/** The resolution-centre thread (plan §4). Append-only in practice; nothing edits a message. */
export const disputeMessage = pgTable(
  "dispute_message",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    disputeId: text("dispute_id")
      .notNull()
      .references(() => dispute.id, { onDelete: "cascade" }),
    senderUserId: text("sender_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("dispute_message_dispute_idx").on(table.disputeId, table.createdAt)],
);

export const disputeStatusHistory = pgTable(
  "dispute_status_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    disputeId: text("dispute_id")
      .notNull()
      .references(() => dispute.id, { onDelete: "cascade" }),
    fromState: disputeStateEnum("from_state"),
    toState: disputeStateEnum("to_state").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("dispute_status_history_dispute_idx").on(table.disputeId)],
);

/**
 * The admin's decision, recorded as data (§7.2's *Deposit History*).
 *
 * Every figure here is what was ACTUALLY posted to the ledger, not a proposal — the row is
 * written in the same transaction as the `dispute_resolution` ledger transaction, so the
 * two can never disagree.
 */
export const depositSettlement = pgTable(
  "deposit_settlement",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    disputeId: text("dispute_id")
      .notNull()
      .references(() => dispute.id, { onDelete: "cascade" }),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    /** Split of the deposit actually held for this line. The two must sum to it exactly. */
    depositToVendor: bigint("deposit_to_vendor", { mode: "bigint" }).notNull(),
    depositToRenter: bigint("deposit_to_renter", { mode: "bigint" }).notNull(),
    /**
     * The part of the claim above the deposit, taken out of what the vendor was going to be
     * paid for this line and handed to the renter instead (§7.2).
     */
    vendorDeduction: bigint("vendor_deduction", { mode: "bigint" }).notNull().default(sql`0`),
    /**
     * What each side was awarded but its funding source could not cover — the vendor's
     * award beyond the deposit, and the renter's beyond this line's vendor money (decision
     * 3: capped, never negative). Recorded rather than dropped; there is no
     * vendor-collection mechanism until Fase 11.
     */
    unrecoveredVendorClaim: bigint("unrecovered_vendor_claim", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    unrecoveredRenterClaim: bigint("unrecovered_renter_claim", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    /** FK added in review Q1.1 — see `dispute.resolvedByAdminId`. */
    decidedByAdminId: text("decided_by_admin_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("deposit_settlement_line_idx").on(table.orderLineId)],
);

/**
 * Renter rates the item + store after the line settles (plan §4, §8 point 11).
 *
 * Three axes, exactly as §4 names them. `orderLineId` is UNIQUE (migration 0014): one
 * review per line, enforced by the database rather than by a service-layer check that a
 * double-submit could race past.
 */
export const review = pgTable(
  "review",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    orderId: text("order_id")
      .notNull()
      .references(() => order.id, { onDelete: "cascade" }),
    reviewerId: text("reviewer_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    storeId: text("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "restrict" }),
    itemId: text("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "restrict" }),
    accuracy: integer("accuracy").notNull(),
    function: integer("function").notNull(),
    communication: integer("communication").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("review_store_idx").on(table.storeId),
    index("review_item_idx").on(table.itemId),
  ],
);

/**
 * The other direction: the vendor rates the renter (plan §4's `reviewed_user`).
 *
 * Separate table rather than a nullable-everything column set on `review` — the axes are
 * genuinely different (there is no "accuracy" of a renter) and a shared table would make
 * every query say which direction it meant.
 */
export const reviewedUser = pgTable(
  "reviewed_user",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    reviewerId: text("reviewer_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    revieweeId: text("reviewee_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    rating: integer("rating").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("reviewed_user_reviewee_idx").on(table.revieweeId)],
);
