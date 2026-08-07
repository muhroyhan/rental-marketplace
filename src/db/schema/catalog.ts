import { pgTable, text, timestamp, boolean, integer, bigint, pgEnum, uniqueIndex, time } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";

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
  date: timestamp("date", { withTimezone: true }).notNull(),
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
  quantity: integer("quantity").notNull().default(1),
  outstandingQuantity: integer("outstanding_quantity").notNull().default(0),
  deposit: bigint("deposit", { mode: "bigint" }).notNull().default(sql`0`),
  replacementValue: bigint("replacement_value", { mode: "bigint" }).notNull().default(sql`0`),
  operatorIncluded: boolean("operator_included").notNull().default(false),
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
  pricePerUnit: bigint("price_per_unit", { mode: "bigint" }).notNull(),
});

export const itemDeliveryPrice = pgTable("item_delivery_price", {
  id: text("id").primaryKey().$defaultFn(createId),
  itemId: text("item_id").notNull().references(() => item.id, { onDelete: "cascade" }),
  zoneName: text("zone_name").notNull(),
  price: bigint("price", { mode: "bigint" }).notNull(),
});
