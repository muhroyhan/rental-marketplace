import { pgTable, text, timestamp, boolean, integer, bigint, real, doublePrecision, pgEnum, uniqueIndex, index, time, date } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";

/**
 * Plan §9's auto-cancel matrix is keyed on this — instant, standard and delay each get
 * different deadlines for the same status. Lives here with `item` (its source of truth);
 * `order_line` freezes a copy at checkout rather than reading it live, same reasoning as
 * `cancellationPolicyId`: a vendor flipping their item's booking type afterwards must not
 * silently move a live order's deadline.
 */
export const bookingTypeEnum = pgEnum("booking_type", ["instant", "standard", "delay"]);

export const cancellationPolicyTypeEnum = pgEnum("cancellation_policy_type", [
  "no_cancellation",
  "immediate_14_days",
  "immediate_7_days",
  "last_minute",
]);

export const store = pgTable("store", {
  id: text("id").primaryKey().$defaultFn(createId),
  ownerId: text("owner_id").notNull().references(() => user.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  city: text("city").notNull(),
  province: text("province").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  /**
   * How many times this vendor has declined/cancelled this year. The manual grants 3 free
   * per year before consequences kick in; `reset-cancel-counter` (plan §10) zeroes it
   * every 1 January. The consequences themselves (auto-close the store, force re-KYC) and
   * the fee amount are plan §8 point 2, still deferred — this is the counter they will
   * read, so the job has something real to reset.
   */
  cancelCounter: integer("cancel_counter").notNull().default(0),
  cancelCounterResetAt: timestamp("cancel_counter_reset_at", { withTimezone: true }),
  /**
   * Fase 14 — pinpoint for radius search. Nullable: every store created before this fase,
   * and any vendor who skips the (optional) pinpoint step, has none. `location` (a
   * PostGIS `geography(Point,4326)`, migration-only — Drizzle has no geography type) is a
   * STORED GENERATED column computed from these two, so the app never writes it directly
   * and it can never drift out of sync with them. Plain doubles rather than a single point
   * type because the vendor pinpoint FORM needs two ordinary number inputs, not a custom
   * type to marshal.
   */
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("store_slug_unique").on(table.slug),
]);

/** Regular weekly opening hours, per day-of-week (0=Sunday..6=Saturday). Holiday overrides are a separate table. */
export const storeHour = pgTable("store_hour", {
  id: text("id").primaryKey().$defaultFn(createId),
  storeId: text("store_id").notNull().references(() => store.id, { onDelete: "cascade" }),
  dayOfWeek: integer("day_of_week").notNull(),
  opensAt: time("opens_at"),
  closesAt: time("closes_at"),
  isClosed: boolean("is_closed").notNull().default(false),
});

export const storeHourOverride = pgTable("store_hour_override", {
  id: text("id").primaryKey().$defaultFn(createId),
  storeId: text("store_id").notNull().references(() => store.id, { onDelete: "cascade" }),
  /**
   * A holiday is a calendar DATE, not an instant (review G4). As `timestamptz` it carried
   * a time-of-day nobody meant, and comparing it against a Jakarta business day shifted
   * by whatever zone happened to write it. `date` has no such ambiguity — the open-hours
   * engine compares it against a `YYYY-MM-DD` Jakarta string.
   */
  date: date("date").notNull(),
  isClosed: boolean("is_closed").notNull().default(true),
  note: text("note"),
});

export const category = pgTable("category", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
}, (table) => [
  uniqueIndex("category_slug_unique").on(table.slug),
]);

export const subcategory = pgTable("subcategory", {
  id: text("id").primaryKey().$defaultFn(createId),
  categoryId: text("category_id").notNull().references(() => category.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
}, (table) => [
  uniqueIndex("subcategory_slug_unique").on(table.slug),
]);

export const unit = pgTable("unit", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
}, (table) => [
  uniqueIndex("unit_name_unique").on(table.name),
]);

/** Refund matrix per policy tier — stored as data (§7.1) so admins can adjust without a deploy. */
export const cancellationPolicy = pgTable("cancellation_policy", {
  id: text("id").primaryKey().$defaultFn(createId),
  name: text("name").notNull(),
  type: cancellationPolicyTypeEnum("type").notNull(),
});

export const cancellationPolicyTier = pgTable("cancellation_policy_tier", {
  id: text("id").primaryKey().$defaultFn(createId),
  policyId: text("policy_id").notNull().references(() => cancellationPolicy.id, { onDelete: "cascade" }),
  minHoursBeforeStart: integer("min_hours_before_start").notNull(),
  refundPercent: integer("refund_percent").notNull(),
});

export const item = pgTable("item", {
  id: text("id").primaryKey().$defaultFn(createId),
  storeId: text("store_id").notNull().references(() => store.id, { onDelete: "cascade" }),
  subcategoryId: text("subcategory_id").notNull().references(() => subcategory.id, { onDelete: "restrict" }),
  unitId: text("unit_id").notNull().references(() => unit.id, { onDelete: "restrict" }),
  cancellationPolicyId: text("cancellation_policy_id").notNull().references(() => cancellationPolicy.id, { onDelete: "restrict" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  /** Capacity. Valid reservation slots are `0 .. quantity-1`. */
  quantity: integer("quantity").notNull().default(1),
  /**
   * @deprecated Review A11 — NOT used by the availability formula. A period-less counter
   * cannot map onto a specific `reservation.slot_index`, so an unavailable unit is now
   * expressed as a `reservation` row with `state = 'blocked'` instead. Kept because plan §5
   * states the column stays; drop it once nothing reads it.
   */
  outstandingQuantity: integer("outstanding_quantity").notNull().default(0),
  deposit: bigint("deposit", { mode: "bigint" }).notNull().default(sql`0`),
  replacementValue: bigint("replacement_value", { mode: "bigint" }).notNull().default(sql`0`),
  operatorIncluded: boolean("operator_included").notNull().default(false),
  /** Source of `order_line.booking_type`, which freezes it at checkout (plan §9). */
  bookingType: bookingTypeEnum("booking_type").notNull().default("standard"),
  /**
   * Per-unit physical dimensions, needed by `selectFleet` (plan §6) for combine-delivery
   * capacity checks. Not money, so unlike `lib/money.ts` there is no integer-only rule —
   * a float kilogram/cubic-metre figure is the natural unit here.
   */
  weightKg: real("weight_kg").notNull().default(0),
  volumeM3: real("volume_m3").notNull().default(0),
  earliestTimeToRent: time("earliest_time_to_rent"),
  latestTimeToRent: time("latest_time_to_rent"),
  isPublished: boolean("is_published").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("item_slug_unique").on(table.slug),
]);

export const itemImage = pgTable("item_image", {
  id: text("id").primaryKey().$defaultFn(createId),
  itemId: text("item_id").notNull().references(() => item.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  sortOrder: integer("sort_order").notNull().default(0),
});

/** Flat per-unit tier price for a duration range — no cumulative tiering (see plan §6). */
export const itemRentalPrice = pgTable("item_rental_price", {
  id: text("id").primaryKey().$defaultFn(createId),
  itemId: text("item_id").notNull().references(() => item.id, { onDelete: "cascade" }),
  minDurationHours: integer("min_duration_hours").notNull(),
  maxDurationHours: integer("max_duration_hours"),
  /**
   * Length of one billable unit. Plan §6 prices per day (`Rp 9.000 × 14 hari`) while §7.3
   * requires hourly rentals, so the unit has to be explicit rather than assumed: 24 bills
   * per day, 1 bills per hour.
   */
  billingUnitHours: integer("billing_unit_hours").notNull().default(24),
  pricePerUnit: bigint("price_per_unit", { mode: "bigint" }).notNull(),
});

/**
 * Fase 14 — "recent" and "popular" discovery filters.
 *
 * Only logged-in views are recorded: there is no anonymous session identity anywhere in
 * this codebase (no guest cookie, `device_token` is for push notifications, not the web),
 * and inventing one is a separate feature, not a discovery-filter detail. A signed-out
 * visitor's "recent" list is therefore client-side (localStorage) — flagged explicitly in
 * `(public)/search`, not silently half-built here.
 *
 * No FK on `itemId`/`userId` to `restrict`/`cascade` deletion of either — a view record of
 * an item that was later unpublished or removed is still a legitimate signal for "popular"
 * ranking (Fase 14 decision — see `search-provider.ts`), so this deliberately survives its
 * subject the way an analytics event would, not the way an inventory row would.
 */
export const itemView = pgTable(
  "item_view",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    itemId: text("item_id").notNull(),
    userId: text("user_id").notNull(),
    viewedAt: timestamp("viewed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("item_view_user_viewed_idx").on(table.userId, table.viewedAt),
    index("item_view_item_idx").on(table.itemId),
  ],
);
