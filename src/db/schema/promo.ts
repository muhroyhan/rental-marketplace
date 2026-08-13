import { pgTable, text, timestamp, integer, bigint, pgEnum, uniqueIndex, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";
import { store, category } from "./catalog";

export const promoTypeEnum = pgEnum("promo_type", ["percent", "fixed"]);
export const promoScopeEnum = pgEnum("promo_scope", ["all", "store", "category", "delivery"]);
export const promoStatusEnum = pgEnum("promo_status", ["scheduled", "active", "expired", "disabled"]);

/**
 * Usage lifecycle (review C2). The manual treated usage as an insert-only counter, which
 * (a) over-sells the quota under concurrency exactly like inventory did, and (b) permanently
 * burns quota on orders that were later cancelled.
 *
 * `reserved` -> `consumed` when the order completes, or -> `voided` when it is cancelled.
 * Quota consumption counts `reserved + consumed`; `voided` returns the slot to the pool.
 */
export const promoUsageStateEnum = pgEnum("promo_usage_state", ["reserved", "consumed", "voided"]);

export const promoCode = pgTable(
  "promo_code",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    code: text("code").notNull(),
    type: promoTypeEnum("type").notNull(),
    scope: promoScopeEnum("scope").notNull().default("all"),
    status: promoStatusEnum("status").notNull().default("scheduled"),
    /** Percent (1-100) when type='percent', else absolute rupiah. */
    value: bigint("value", { mode: "bigint" }).notNull(),
    /** Cap on the discount for percent promos; null = uncapped. */
    maxDiscount: bigint("max_discount", { mode: "bigint" }),
    minTransaction: bigint("min_transaction", { mode: "bigint" }).notNull().default(sql`0`),
    /** Total redemptions allowed across all users; null = unlimited. */
    quota: integer("quota"),
    /** Redemptions allowed per user; null = unlimited. */
    perUserLimit: integer("per_user_limit"),
    /** Share of the discount the platform absorbs, 0-100. Remainder is borne by the vendor. */
    platformBornePercent: integer("platform_borne_percent").notNull().default(100),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("promo_code_code_unique").on(table.code)],
);

export const promoCodeStore = pgTable("promo_code_store", {
  id: text("id").primaryKey().$defaultFn(createId),
  promoCodeId: text("promo_code_id")
    .notNull()
    .references(() => promoCode.id, { onDelete: "cascade" }),
  storeId: text("store_id")
    .notNull()
    .references(() => store.id, { onDelete: "cascade" }),
});

export const promoCodeCategory = pgTable("promo_code_category", {
  id: text("id").primaryKey().$defaultFn(createId),
  promoCodeId: text("promo_code_id")
    .notNull()
    .references(() => promoCode.id, { onDelete: "cascade" }),
  categoryId: text("category_id")
    .notNull()
    .references(() => category.id, { onDelete: "cascade" }),
});

export const promoCodeUsage = pgTable(
  "promo_code_usage",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    promoCodeId: text("promo_code_id")
      .notNull()
      .references(() => promoCode.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    orderId: text("order_id"),
    state: promoUsageStateEnum("state").notNull().default("reserved"),
    /** Frozen at checkout (review C1) — never recomputed from `promoCode` afterwards. */
    discountAmount: bigint("discount_amount", { mode: "bigint" }).notNull(),
    platformBorneAmount: bigint("platform_borne_amount", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("promo_code_usage_active_idx").on(table.promoCodeId, table.state),
    index("promo_code_usage_user_idx").on(table.promoCodeId, table.userId, table.state),
  ],
);
