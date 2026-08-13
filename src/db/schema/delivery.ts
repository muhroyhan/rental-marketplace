import { pgTable, text, timestamp, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";
import { orderLine } from "./order";

/**
 * Fase 7's own vocabulary — never Biteship's raw strings (plan §2's adapter boundary).
 * Biteship alone has 14 status values (confirmed, allocated, pickingUp, picked, inTransit,
 * droppingOff, returnInTransit, onHold, delivered, rejected, courierNotFound, returned,
 * cancelled, disposed — verified against their docs); a second courier provider would
 * have its own different set. Ten internal statuses is the coarser, provider-agnostic
 * shape every adapter maps onto, chosen to cover what plan §9 actually needs downstream:
 * pre-pickup phases collapse into `requested`, in-transit variants collapse into
 * `in_transit`, everything else keeps its own bucket because Fase 8 will want to
 * distinguish them (a courier-not-found cancellation is not the same signal as a rejected
 * delivery).
 */
export const shipmentStatusEnum = pgEnum("shipment_status", [
  "requested",
  "picked_up",
  "in_transit",
  "on_hold",
  "delivered",
  "failed",
  "cancelled",
  "returning",
  "returned",
  "disposed",
]);

export const shipmentProviderEnum = pgEnum("shipment_provider", ["biteship", "mock"]);

/**
 * One row per courier booking. Deliberately NOT unique-per-order-line: a failed/cancelled
 * shipment can be re-booked, and each attempt gets its own row rather than overwriting
 * history.
 *
 * This fase stops at "status tersimpan & terbaca" — nothing here writes to `order_line`.
 * Driving `outForDelivery -> renting` off shipment status is Fase 8's job.
 */
export const shipment = pgTable(
  "shipment",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    orderLineId: text("order_line_id")
      .notNull()
      .references(() => orderLine.id, { onDelete: "restrict" }),
    provider: shipmentProviderEnum("provider").notNull(),
    providerReference: text("provider_reference").notNull(),
    /** Which `Fleet` tier (`modules/delivery/policy`, Fase 4) this booking used. */
    fleetId: text("fleet_id").notNull(),
    status: shipmentStatusEnum("status").notNull().default("requested"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("shipment_provider_reference_unique").on(table.provider, table.providerReference),
    index("shipment_order_line_idx").on(table.orderLineId),
  ],
);

/** Plan §9-style audit trail, mirroring `order_line_status_history`'s shape. */
export const shipmentStatusHistory = pgTable(
  "shipment_status_history",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    shipmentId: text("shipment_id")
      .notNull()
      .references(() => shipment.id, { onDelete: "cascade" }),
    fromStatus: shipmentStatusEnum("from_status"),
    toStatus: shipmentStatusEnum("to_status").notNull(),
    /** The provider's own string verbatim (e.g. Biteship's `"droppingOff"`) — audit only. */
    rawProviderStatus: text("raw_provider_status"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("shipment_status_history_shipment_idx").on(table.shipmentId)],
);
