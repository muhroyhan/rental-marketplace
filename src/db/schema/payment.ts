import { pgTable, text, timestamp, bigint, pgEnum, uniqueIndex, index, type AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";
import { order, orderLine } from "./order";

/**
 * H1. `pending` = created inside the checkout transaction, gateway not called yet.
 * `awaiting_gateway` = gateway call returned a token and we are waiting for the webhook.
 *
 * The split exists because B2 forbids external I/O inside the retried checkout closure:
 * a retry would mint a second Snap token and the renter could pay twice. So checkout
 * commits at `pending`, the gateway is called outside the transaction, and a short second
 * transaction moves it to `awaiting_gateway` (review A5).
 */
export const paymentIntentStateEnum = pgEnum("payment_intent_state", [
  "pending",
  "awaiting_gateway",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);

/**
 * I2 — what this intent is COLLECTING FOR.
 *
 * Fase 9 introduces a second kind of money on an order that is already paid: the price
 * difference of a reschedule. Three separate paths built in Fase 5/6 assume every intent
 * belonging to an order is that order's checkout intent, and each one destroys a
 * reschedule payment on contact — the webhook refunds it (D1), intent expiry cancels the
 * WHOLE order (D2), and a sibling line cancelling retires it (D3). One column tells them
 * apart; every query keyed on `order_id` alone must now say which purpose it means.
 */
export const paymentIntentPurposeEnum = pgEnum("payment_intent_purpose", [
  "checkout",
  "reschedule",
]);

export const paymentIntent = pgTable(
  "payment_intent",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderId: text("order_id")
      .notNull()
      .references(() => order.id, { onDelete: "cascade" }),
    purpose: paymentIntentPurposeEnum("purpose").notNull().default("checkout"),
    /**
     * Which line the reschedule difference belongs to. Null for `checkout` intents, which
     * fund the whole order. Set for `reschedule`, because a reschedule is always scoped to
     * one line (F2) and the partial unique index in migration 0012 keys off it.
     */
    orderLineId: text("order_line_id").references((): AnyPgColumn => orderLine.id, {
      onDelete: "cascade",
    }),
    state: paymentIntentStateEnum("state").notNull().default("pending"),
    /** Total still to collect = balancePortion + gatewayPortion. */
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    /** Funded from the renter's Platform Balance, held in `renter_balance_reserved` (C1). */
    balancePortion: bigint("balance_portion", { mode: "bigint" }).notNull().default(sql`0`),
    /** Funded by the external gateway. */
    gatewayPortion: bigint("gateway_portion", { mode: "bigint" }).notNull().default(sql`0`),
    gatewayReference: text("gateway_reference"),
    /**
     * THE single deadline for this checkout (review D2). `reservation.expires_at` is set
     * to this exact instant rather than recomputing `now() + 2h`, and the auto-cancel job
     * keys off the same column — two independently derived deadlines always drift.
     */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("payment_intent_order_idx").on(table.orderId)],
);

/**
 * H2. Webhook de-duplication enforced by the database, not by handler discipline —
 * the same choice A1 and C2 made elsewhere. The handler inserts first; a `23505` means
 * this delivery is a duplicate and must be acknowledged without reprocessing (review C4).
 */
export const webhookEvent = pgTable(
  "webhook_event",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    payload: text("payload"),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("webhook_event_provider_event_unique").on(table.provider, table.providerEventId),
  ],
);

/**
 * H3. A renter's outstanding debt as a CLAIMABLE ROW rather than a derived figure.
 *
 * Plan §7.2 makes balance an aggregation of `ledger_entry`, so there is nothing to lock
 * and two tabs both attach the same debt (review E1). Materialising it gives checkout a
 * row to claim with a conditional UPDATE, and the partial unique index in migration 0004
 * guarantees at most one open claim per user.
 */
export const debtClaimStateEnum = pgEnum("debt_claim_state", [
  "outstanding",
  "attached",
  "settled",
  "released",
]);

export const debtClaim = pgTable(
  "debt_claim",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /**
     * Fixed once attached (review E3). A refund landing afterwards credits balance
     * normally and the renter ends up positive — recomputing here would reopen E1's race.
     */
    amount: bigint("amount", { mode: "bigint" }).notNull(),
    state: debtClaimStateEnum("state").notNull().default("outstanding"),
    attachedOrderId: text("attached_order_id").references(() => order.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (table) => [index("debt_claim_user_idx").on(table.userId, table.state)],
);
