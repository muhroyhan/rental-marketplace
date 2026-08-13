import { pgTable, text, timestamp, integer, bigint, real, pgEnum } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createId } from "@/lib/id";
import { user } from "./identity";
import { store, item } from "./catalog";
import { userAddress } from "./identity";
import { tstzrange } from "./availability";
import { promoCode } from "./promo";

export const cartStatusEnum = pgEnum("cart_status", ["active", "abandoned", "converted"]);

export const cart = pgTable("cart", {
  id: text("id").primaryKey().$defaultFn(createId),
  renterId: text("renter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  status: cartStatusEnum("status").notNull().default("active"),
  /**
   * Promo application is a VALIDATION SNAPSHOT, not a freeze (that is Fase 5's
   * `freezePricingSnapshot`, review C1). No quota is reserved here — reserving at
   * add-to-cart time would let an abandoned cart permanently burn a redemption, the exact
   * class of bug review C2 fixed for orders. `reservePromoUsage` only runs at checkout.
   */
  promoCodeId: text("promo_code_id").references(() => promoCode.id, { onDelete: "set null" }),
  /** Last computed discount, refreshed by `revalidateCartPromo` on every cart mutation. */
  promoDiscountSnapshot: bigint("promo_discount_snapshot", { mode: "bigint" }),
  /**
   * Null while valid. Set (not cleared silently) the moment revalidation fails, so the
   * caller can tell the renter exactly why — "beri tahu user eksplisit, jangan diam-diam
   * hapus diskon". `promoCodeId` stays put either way; only this flips.
   */
  promoInvalidReason: text("promo_invalid_reason"),
  promoValidatedAt: timestamp("promo_validated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One delivery trip: fixed store + destination + courier/fleet + rental period. Plan §6's
 * 5 combine-delivery conditions are exactly "these 4 fields match across lines, and the
 * chosen fleet still has room" — a group only ever spans lines that already satisfy the
 * first 4, so the group itself carries them once instead of duplicating them per line.
 */
export const deliveryGroup = pgTable("delivery_group", {
  id: text("id").primaryKey().$defaultFn(createId),
  cartId: text("cart_id")
    .notNull()
    .references(() => cart.id, { onDelete: "cascade" }),
  storeId: text("store_id")
    .notNull()
    .references(() => store.id, { onDelete: "cascade" }),
  destinationAddressId: text("destination_address_id")
    .notNull()
    .references(() => userAddress.id, { onDelete: "restrict" }),
  /** Identifies one `Fleet` tier from `modules/delivery/policy` (e.g. "motor" | "car" | "van"). */
  fleetId: text("fleet_id").notNull(),
  period: tstzrange("period").notNull(),
  totalWeightKg: real("total_weight_kg").notNull().default(0),
  totalVolumeM3: real("total_volume_m3").notNull().default(0),
  deliveryFee: bigint("delivery_fee", { mode: "bigint" }).notNull().default(sql`0`),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const cartLine = pgTable("cart_line", {
  id: text("id").primaryKey().$defaultFn(createId),
  cartId: text("cart_id")
    .notNull()
    .references(() => cart.id, { onDelete: "cascade" }),
  itemId: text("item_id")
    .notNull()
    .references(() => item.id, { onDelete: "cascade" }),
  /** Null = self-pickup, no delivery group. Deleting the group ungroups the line, nothing more. */
  deliveryGroupId: text("delivery_group_id").references(() => deliveryGroup.id, {
    onDelete: "set null",
  }),
  qty: integer("qty").notNull(),
  period: tstzrange("period").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
