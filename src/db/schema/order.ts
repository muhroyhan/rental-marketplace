import { pgTable, text, timestamp, integer, bigint, real, pgEnum, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";
import { store, item, cancellationPolicy, bookingTypeEnum } from "./catalog";
import { tstzrange } from "./availability";
import { promoCode, promoCodeUsage } from "./promo";

/**
 * Plan §9's state machine. Status lives on `order_line`, never on `order` — one order can
 * span several stores and each line settles on its own schedule (plan §4). The aggregate
 * order status is derived "worst-status-wins", not stored.
 *
 * Fase 5 only drives `awaitingPayment -> awaitingConfirmation | cancelled`; the rest of
 * the transition table is Fase 6.
 */
export const orderLineStatusEnum = pgEnum("order_line_status", [
  "awaitingPayment",
  "pendingVerification",
  "awaitingConfirmation",
  "awaitingReschedulePayment",
  "waitingForDelivery",
  "waitingForPickup",
  "outForDelivery",
  "renting",
  "returned",
  "completed",
  "disputed",
  "cancelled",
  "declined",
]);

export const order = pgTable(
  "order",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    renterId: text("renter_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    /** The cart this came from. Kept for traceability; the cart itself is `converted`. */
    cartId: text("cart_id"),
    promoCodeId: text("promo_code_id").references(() => promoCode.id, { onDelete: "set null" }),
    promoUsageId: text("promo_usage_id").references(() => promoCodeUsage.id, {
      onDelete: "set null",
    }),
    /** Frozen at checkout, never recomputed from `promo_code` afterwards (review C1). */
    promoDiscount: bigint("promo_discount", { mode: "bigint" }).notNull().default(sql`0`),
    promoDiscountBornByPlatform: bigint("promo_discount_borne_by_platform", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    /** Sum of every line's `capturedTotal`. The ceiling for all refunds (review E3). */
    capturedTotal: bigint("captured_total", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("order_renter_idx").on(table.renterId)],
);

export const orderLine = pgTable(
  "order_line",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderId: text("order_id")
      .notNull()
      .references(() => order.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "restrict" }),
    storeId: text("store_id")
      .notNull()
      .references(() => store.id, { onDelete: "restrict" }),
    /**
     * Which policy applied, frozen at checkout (Fase 6 retrofit — this was missing from
     * Fase 5's checkout even though every other pricing input is frozen there per C1).
     * Freezing WHICH policy applies protects against the vendor reassigning the item to a
     * stricter/looser policy after the fact; the tier PERCENTAGES underneath it are read
     * live from `cancellation_policy_tier`, matching plan §7.1's intent that they stay
     * admin-editable without a deploy.
     */
    cancellationPolicyId: text("cancellation_policy_id")
      .notNull()
      .references(() => cancellationPolicy.id, { onDelete: "restrict" }),
    /** Mirrors the cart's `delivery_group`; the group row itself dies with the cart. */
    deliveryGroupRef: text("delivery_group_ref"),
    qty: integer("qty").notNull(),
    period: tstzrange("period").notNull(),
    status: orderLineStatusEnum("status").notNull().default("awaitingPayment"),
    /** Frozen at checkout; drives plan §9's per-type auto-cancel deadlines (review A4). */
    bookingType: bookingTypeEnum("booking_type").notNull().default("standard"),
    /** Why this line ended up cancelled/declined, e.g. `inventory_lost` (review H7/D3). */
    cancelReason: text("cancel_reason"),
    /**
     * Set when the vendor finishes inspecting (`renting -> returned`). Until this instant
     * passes with no dispute open, `settle-completed-orders` leaves the money alone
     * (plan §7.2's 72-hour window). Storing the END instant rather than a `completed_at`
     * keeps the window length as data — admin can shorten or extend it without a deploy,
     * matching how §7.1 treats the refund matrix (review C3).
     */
    disputeWindowEndsAt: timestamp("dispute_window_ends_at", { withTimezone: true }),
    /** Stamped by the settlement job when funds are released — makes re-runs a no-op (review C2). */
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /**
     * I5 — the instant every refund tier is measured against, frozen at checkout and NEVER
     * moved by a reschedule (F1).
     *
     * `period` is the wrong anchor because Fase 9 lets it move: a renter owed 0% for
     * cancelling tomorrow's booking could reschedule three months out and cancel for 100%.
     * The tier must answer "how much notice did you give against what you originally
     * booked", so it reads this column instead of `lower(period)`.
     */
    refundAnchorAt: timestamp("refund_anchor_at", { withTimezone: true }).notNull(),

    // --- Frozen pricing snapshot (review C1 / plan §6). Never recomputed. ---
    unitPrice: bigint("unit_price", { mode: "bigint" }).notNull(),
    billingUnitHours: integer("billing_unit_hours").notNull(),
    billingUnits: integer("billing_units").notNull(),
    rentSubtotal: bigint("rent_subtotal", { mode: "bigint" }).notNull(),
    renterFee: bigint("renter_fee", { mode: "bigint" }).notNull(),
    depositTotal: bigint("deposit_total", { mode: "bigint" }).notNull(),
    deliveryFee: bigint("delivery_fee", { mode: "bigint" }).notNull(),
    taxAmount: bigint("tax_amount", { mode: "bigint" }).notNull().default(sql`0`),
    vendorFeeRate: real("vendor_fee_rate").notNull(),
    /**
     * I6 — frozen alongside `vendorFeeRate`, which was already frozen while this one was
     * only a module constant (`FEE_RATES.renter`). A reschedule reprices the line, and
     * repricing an old order at a fee rate the platform changed last week is exactly the
     * class of drift C1 exists to prevent.
     */
    renterFeeRate: real("renter_fee_rate").notNull().default(0.05),
    vendorFee: bigint("vendor_fee", { mode: "bigint" }).notNull(),
    promoDiscount: bigint("promo_discount", { mode: "bigint" }).notNull().default(sql`0`),
    promoDiscountBornByPlatform: bigint("promo_discount_borne_by_platform", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    /**
     * MUTABLE from Fase 9 on: a reschedule top-up raises it, because it is the ceiling
     * every later refund is bounded by (E3). Leaving it at the checkout figure would trap
     * the top-up — a 100% cancellation could not return money the renter demonstrably paid.
     */
    capturedTotal: bigint("captured_total", { mode: "bigint" }).notNull(),
    /**
     * I3 — running total already returned to the renter for this line.
     *
     * `assertRefundWithinCaptured` takes a `priorRefunds` list that `refundOrderLine`
     * hard-codes to `[]`. That was true while cancellation was terminal and could happen
     * once; a reschedule shortening credit is a refund that happens BEFORE a possible
     * cancellation, so the second refund has to know about the first (D4).
     */
    refundedTotal: bigint("refunded_total", { mode: "bigint" }).notNull().default(sql`0`),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("order_line_order_idx").on(table.orderId),
    index("order_line_status_idx").on(table.status),
  ],
);

/**
 * I1 — where a reschedule lives (E1, option b).
 *
 * The order line's OWN status deliberately does not change while a request is in flight.
 * Putting the state here instead means: no new edges in `TRANSITIONS` (which Fase 6 and
 * Fase 8 both depend on), every existing deadline keeps running against the line, and the
 * line never becomes immune to the §9 auto-cancel matrix by sitting in a status the matrix
 * has no row for. `awaitingReschedulePayment` stays in the enum, dormant.
 */
export const rescheduleRequestStateEnum = pgEnum("reschedule_request_state", [
  /** Renter asked; target period is held; vendor has not decided. */
  "pending",
  /** Vendor approved and money is owed. Skipped entirely when `priceDelta <= 0`. */
  "awaitingPayment",
  "applied",
  "declined",
  "expired",
  /** The line died underneath it (cancelled/declined) — swept by `doCompensateOrderLine` (G2). */
  "cancelled",
]);

/**
 * Two operations, never one function with a flag (F2). `reschedule` moves the dates of a
 * booking that has not started; `extend` only pushes `upper(period)` of one already running.
 */
export const rescheduleKindEnum = pgEnum("reschedule_kind", ["reschedule", "extend"]);

export const rescheduleRequest = pgTable(
  "reschedule_request",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    kind: rescheduleKindEnum("kind").notNull(),
    state: rescheduleRequestStateEnum("state").notNull().default("pending"),
    /** Where the line is being moved to. The live `order_line.period` is untouched until `applied`. */
    requestedPeriod: tstzrange("requested_period").notNull(),

    // --- Repriced snapshot, frozen when the request is created ---------------
    // Recomputed at request time and then fixed, for the same reason the checkout snapshot
    // is: the renter agreed to THIS number, and the vendor approved THIS number.
    /** `min(frozen, today's tier)` for extensions — the B2 fairness rule. */
    newUnitPrice: bigint("new_unit_price", { mode: "bigint" }).notNull(),
    newBillingUnits: integer("new_billing_units").notNull(),
    newRentSubtotal: bigint("new_rent_subtotal", { mode: "bigint" }).notNull(),
    newRenterFee: bigint("new_renter_fee", { mode: "bigint" }).notNull(),
    newVendorFee: bigint("new_vendor_fee", { mode: "bigint" }).notNull(),
    /** Signed: positive = renter owes more, negative = renter is owed a credit. */
    priceDelta: bigint("price_delta", { mode: "bigint" }).notNull(),

    /** Set only when `priceDelta > 0`. `purpose = 'reschedule'` (I2). */
    paymentIntentId: text("payment_intent_id"),
    /** When the held target period is given up if nothing happens (G1). */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("reschedule_request_line_idx").on(table.orderLineId, table.state),
    index("reschedule_request_expires_idx").on(table.expiresAt),
  ],
);

/** Plan §9: every transition writes a row here. */
export const orderLineStatusHistory = pgTable(
  "order_line_status_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "cascade" }),
    fromStatus: orderLineStatusEnum("from_status"),
    toStatus: orderLineStatusEnum("to_status").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("order_line_status_history_line_idx").on(table.orderLineId)],
);
