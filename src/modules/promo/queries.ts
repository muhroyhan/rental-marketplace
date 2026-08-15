import { and, desc, eq, sql } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import { promoCode, promoCodeStore } from "@/db/schema/promo";

/** Read-only promo queries feeding the UI (mirrors `notification/queries.ts`'s pattern). */

/**
 * Resolve the code a renter typed to the `promoCodeId` that
 * `cart.service.applyPromoToCart` requires. Case-insensitive: codes are stored uppercase by
 * convention but nothing forces the renter's keyboard to agree.
 */
export async function getPromoCodeByCode(
  executor: Executor,
  code: string,
): Promise<{ id: string; code: string } | null> {
  const [row] = await executor
    .select({ id: promoCode.id, code: promoCode.code })
    .from(promoCode)
    .where(sql`upper(${promoCode.code}) = upper(${code})`)
    .limit(1);
  return row ?? null;
}

export async function getPromoCodeById(
  executor: Executor,
  promoCodeId: string,
): Promise<{ id: string; code: string } | null> {
  const [row] = await executor
    .select({ id: promoCode.id, code: promoCode.code })
    .from(promoCode)
    .where(eq(promoCode.id, promoCodeId))
    .limit(1);
  return row ?? null;
}

export type PromoCodeRow = typeof promoCode.$inferSelect;

/** Admin listing (`(admin)/promos`) — every promo, newest first, no visibility filter. */
export async function listPromoCodes(executor: Executor): Promise<PromoCodeRow[]> {
  return executor.select().from(promoCode).orderBy(desc(promoCode.createdAt));
}

/** Active promos explicitly scoped to one store, for that store's vendor to audit. */
export async function listActivePromoCodesForStore(executor: Executor, storeId: string): Promise<PromoCodeRow[]> {
  return executor
    .select({ promoCode })
    .from(promoCodeStore)
    .innerJoin(promoCode, eq(promoCodeStore.promoCodeId, promoCode.id))
    .where(and(eq(promoCodeStore.storeId, storeId), eq(promoCode.status, "active")))
    .orderBy(desc(promoCode.createdAt))
    .then((rows) => rows.map((row) => row.promoCode));
}

/**
 * Design audit (Phase 6.5 finding #9) — home page promo banner. Platform-wide promos only
 * (`scope = "all"`): a store- or category-scoped promo advertised to every visitor would
 * misrepresent who can actually use it. `promoCode` has no marketing-copy column (no
 * title/banner text anywhere in the schema) — the banner's wording is generated from the
 * real `type`/`value`/`minTransaction` fields at render time, not fabricated.
 */
export async function listActivePlatformPromos(executor: Executor, limit = 3): Promise<PromoCodeRow[]> {
  return executor
    .select()
    .from(promoCode)
    .where(and(eq(promoCode.scope, "all"), eq(promoCode.status, "active")))
    .orderBy(desc(promoCode.createdAt))
    .limit(limit);
}
