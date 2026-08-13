import {
  pgTable,
  text,
  timestamp,
  integer,
  pgEnum,
  index,
  customType,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";
import { item } from "./catalog";
import { orderLine, rescheduleRequest } from "./order";

/**
 * Postgres `tstzrange`. Drizzle has no native range type, so we carry it as the
 * literal Postgres text form (e.g. `["2026-01-01 00:00+00","2026-01-05 00:00+00")`)
 * and build/parse it through `modules/availability/period.ts`.
 *
 * Bounds are ALWAYS half-open `[)` — enforced in the DB by `reservation_period_halfopen`
 * (review A3). Without that, a rental ending 12:00 and one starting 12:00 would
 * overlap under `&&` and be wrongly rejected.
 */
export const tstzrange = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tstzrange";
  },
});

/**
 * `blocked` = unit unavailable for reasons outside the order flow (maintenance,
 * damage, admin hold). It participates in the exclusion constraint exactly like
 * `hold`/`confirmed`, which is what lets us drop `item.outstanding_quantity` from
 * the availability formula entirely (review A11).
 */
export const reservationStateEnum = pgEnum("reservation_state", [
  "hold",
  "confirmed",
  "released",
  "blocked",
]);

/**
 * One row per physical unit-period, NOT per cart line (review A1).
 *
 * The plan's original `EXCLUDE (item_id WITH =, period WITH &&)` silently caps every
 * item at quantity 1, because it forbids any two overlapping active reservations for
 * an item regardless of how many units exist. `slot_index` (0 .. quantity-1) makes the
 * constraint per-unit, so a qty-3 cart line inserts 3 rows against 3 distinct slots.
 *
 * The exclusion constraint, the half-open CHECK, and `btree_gist` all live in
 * migration `0001_availability_and_ledger_constraints.sql` — they cannot be expressed
 * in Drizzle's TS schema (review A2).
 */
export const reservation = pgTable(
  "reservation",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    itemId: text("item_id")
      .notNull()
      .references(() => item.id, { onDelete: "cascade" }),
    slotIndex: integer("slot_index").notNull(),
    /**
     * Bound to its order line once payment confirms (H6). RESTRICT, not CASCADE: a
     * reservation must never be orphaned, and an order line that still holds inventory
     * must not be deletable out from under it.
     */
    orderLineId: text("order_line_id").references((): AnyPgColumn => orderLine.id, {
      onDelete: "restrict",
    }),
    cartLineId: text("cart_line_id"),
    /**
     * I4 — set on the `hold` a reschedule takes for its TARGET period (E2).
     *
     * `releaseExpiredHolds` sweeps every `state='hold'` past its `expires_at`, which would
     * silently free a reschedule's target and leave the request pointing at dead inventory
     * (G1). Marking the row lets that job skip it and hands ownership to
     * `expire-reschedule-requests`, which releases the hold and closes the request together.
     */
    rescheduleRequestId: text("reschedule_request_id").references(
      (): AnyPgColumn => rescheduleRequest.id,
      { onDelete: "cascade" },
    ),
    state: reservationStateEnum("state").notNull().default("hold"),
    period: tstzrange("period").notNull(),
    /** Only meaningful while `state = 'hold'`; 2h checkout window per plan §5. */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("reservation_item_state_idx").on(table.itemId, table.state),
    index("reservation_expires_at_idx").on(table.expiresAt),
    index("reservation_order_line_idx").on(table.orderLineId),
  ],
);
