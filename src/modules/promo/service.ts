import { and, eq, inArray, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { promoCode, promoCodeStore, promoCodeCategory, promoCodeUsage } from "@/db/schema/promo";
import { ConflictError, IllegalTransitionError, NotFoundError } from "@/lib/errors";
import {
  applyPromo,
  canTransitionUsage,
  type PromoApplication,
  type PromoCartLine,
  type PromoDefinition,
  type PromoScope,
  type PromoStatus,
  type PromoType,
  type PromoUsageState,
} from "./policy";

const CONSUMING: PromoUsageState[] = ["reserved", "consumed"];

/** The `promo_code_store` / `promo_code_category` rows a scoped promo is defined by. */
export type PromoScopeMembers = {
  storeIds: readonly string[];
  categoryIds: readonly string[];
};

/**
 * Read the scope tables `createPromoCode` writes.
 *
 * Loaded unconditionally rather than only for `scope: 'store' | 'category'`. A branch on
 * the scope would be cheaper and would rot: `eligibleBase`'s switch is exhaustive over
 * `PromoScope`, so TypeScript catches a new scope variant THERE, but it would not catch a
 * new variant that needs members here. Two reads against tiny tables is the cheaper risk.
 */
export async function loadPromoScopeMembers(
  executor: Executor,
  promoCodeId: string,
): Promise<PromoScopeMembers> {
  const [storeRows, categoryRows] = await Promise.all([
    executor
      .select({ storeId: promoCodeStore.storeId })
      .from(promoCodeStore)
      .where(eq(promoCodeStore.promoCodeId, promoCodeId)),
    executor
      .select({ categoryId: promoCodeCategory.categoryId })
      .from(promoCodeCategory)
      .where(eq(promoCodeCategory.promoCodeId, promoCodeId)),
  ]);

  return {
    storeIds: storeRows.map((row) => row.storeId),
    categoryIds: categoryRows.map((row) => row.categoryId),
  };
}

/**
 * Row -> pure `PromoDefinition`, shared so callers never hand-roll this mapping.
 *
 * `members` is REQUIRED, not optional with an empty default. It used to be absent entirely,
 * and the omission was invisible: `eligibleBase` reads `promo.storeIds ?? []`, so a
 * store-scoped promo silently matched no cart line and every redemption failed with
 * `no_eligible_lines` — admin-created, admin-listed as active, and impossible to use. An
 * optional parameter would have reproduced that bug the moment a caller forgot it. Required
 * makes forgetting a compile error instead of a promo that quietly never works.
 */
export function toPromoDefinition(
  row: typeof promoCode.$inferSelect,
  members: PromoScopeMembers,
): PromoDefinition {
  return {
    id: row.id,
    type: row.type,
    scope: row.scope,
    status: row.status,
    value: row.value,
    maxDiscount: row.maxDiscount,
    minTransaction: row.minTransaction,
    quota: row.quota,
    perUserLimit: row.perUserLimit,
    platformBornePercent: row.platformBornePercent,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    storeIds: members.storeIds,
    categoryIds: members.categoryIds,
  };
}

export async function loadPromoDefinition(
  executor: Executor,
  promoCodeId: string,
): Promise<PromoDefinition | null> {
  const [row] = await executor.select().from(promoCode).where(eq(promoCode.id, promoCodeId));
  if (!row) return null;
  return toPromoDefinition(row, await loadPromoScopeMembers(executor, promoCodeId));
}

export async function countUserConsumingUsages(
  executor: Executor,
  promoCodeId: string,
  userId: string,
): Promise<number> {
  const [{ total }] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(promoCodeUsage)
    .where(
      and(
        eq(promoCodeUsage.promoCodeId, promoCodeId),
        eq(promoCodeUsage.userId, userId),
        inArray(promoCodeUsage.state, CONSUMING),
      ),
    );
  return total;
}

/**
 * Reserve one redemption, enforcing the quota under concurrency (review C2).
 *
 * Promo quota has the same over-sell shape as inventory: two renters racing for the last
 * redemption both count 99 used and both insert. Counting in application code only holds
 * if every caller happens to read inside the same transaction, so serialise redemptions
 * of the same code by locking its `promo_code` row first. Contention is per-code, so
 * unrelated promos never block each other.
 */
export type ReservePromoInput = {
  promoCodeId: string;
  userId: string;
  lines: readonly PromoCartLine[];
  orderId?: string;
  now?: Date;
};

export type ReservePromoResult = {
  usageId: string;
  application: Extract<PromoApplication, { ok: true }>;
};

/**
 * Assumes the caller owns the transaction (review A1).
 *
 * Checkout must call this BEFORE inserting any reservation: the `promo_code` row lock and
 * the reservation GiST locks are two distinct lock classes, and acquiring them in
 * inconsistent order across concurrent checkouts deadlocks. A fixed global order —
 * promo first, then reservations sorted by `item_id` (review A9) — prevents it by design
 * rather than leaving it to the retry loop to mop up (review A3).
 */
export async function doReservePromoUsage(
  tx: Tx,
  input: ReservePromoInput,
): Promise<ReservePromoResult> {
  const now = input.now ?? new Date();

  const [locked] = await tx
    .select()
    .from(promoCode)
    .where(eq(promoCode.id, input.promoCodeId))
    .for("update");
  if (!locked) throw new NotFoundError("promoCode", input.promoCodeId);

  const [{ total }] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(promoCodeUsage)
    .where(
      and(
        eq(promoCodeUsage.promoCodeId, input.promoCodeId),
        inArray(promoCodeUsage.state, CONSUMING),
      ),
    );

  const [{ perUser }] = await tx
    .select({ perUser: sql<number>`count(*)::int` })
    .from(promoCodeUsage)
    .where(
      and(
        eq(promoCodeUsage.promoCodeId, input.promoCodeId),
        eq(promoCodeUsage.userId, input.userId),
        inArray(promoCodeUsage.state, CONSUMING),
      ),
    );

  // Same transaction as the `FOR UPDATE` above, so the scope this redemption is judged
  // against is the one held by the lock — not a copy read before it.
  const members = await loadPromoScopeMembers(tx, input.promoCodeId);

  const application = applyPromo({
    promo: toPromoDefinition(locked, members),
    lines: input.lines,
    now,
    consumingCount: total,
    userConsumingCount: perUser,
  });

  if (!application.ok) {
    throw new ConflictError(`Promo tidak dapat dipakai: ${application.reason}`);
  }

  const [usage] = await tx
    .insert(promoCodeUsage)
    .values({
      promoCodeId: input.promoCodeId,
      userId: input.userId,
      orderId: input.orderId,
      state: "reserved",
      // Frozen here, never recomputed from `promoCode` afterwards (review C1).
      discountAmount: application.discount,
      platformBorneAmount: application.platformBorne,
    })
    .returning({ id: promoCodeUsage.id });

  return { usageId: usage.id, application };
}

/** Standalone entry point: opens its own transaction. */
export async function reservePromoUsage(
  db: Database,
  input: ReservePromoInput,
): Promise<ReservePromoResult> {
  return db.transaction((tx) => doReservePromoUsage(tx, input));
}

async function doTransitionUsage(
  tx: Tx,
  usageId: string,
  to: PromoUsageState,
): Promise<void> {
  const [current] = await tx
    .select()
    .from(promoCodeUsage)
    .where(eq(promoCodeUsage.id, usageId))
    .for("update");
  if (!current) throw new NotFoundError("promoCodeUsage", usageId);

  if (current.state === to) return;
  if (!canTransitionUsage(current.state, to)) {
    throw new IllegalTransitionError(current.state, to);
  }

  await tx
    .update(promoCodeUsage)
    .set({ state: to, updatedAt: new Date() })
    .where(eq(promoCodeUsage.id, usageId));
}

/** Order reached `completed` — the redemption is final. */
export async function doConsumePromoUsage(tx: Tx, usageId: string): Promise<void> {
  await doTransitionUsage(tx, usageId, "consumed");
}

/** Order cancelled/declined — hand the redemption back to the pool (review C2). */
export async function doVoidPromoUsage(tx: Tx, usageId: string): Promise<void> {
  await doTransitionUsage(tx, usageId, "voided");
}

export async function consumePromoUsage(db: Database, usageId: string): Promise<void> {
  await db.transaction((tx) => doConsumePromoUsage(tx, usageId));
}

export async function voidPromoUsage(db: Database, usageId: string): Promise<void> {
  await db.transaction((tx) => doVoidPromoUsage(tx, usageId));
}

export async function countConsumingUsages(
  executor: Executor,
  promoCodeId: string,
): Promise<number> {
  const [{ total }] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(promoCodeUsage)
    .where(
      and(eq(promoCodeUsage.promoCodeId, promoCodeId), inArray(promoCodeUsage.state, CONSUMING)),
    );
  return total;
}

// ---------------------------------------------------------------------------
// Promo master (admin CRUD) — reuses `applyPromo`'s existing cap/scope validation at
// redemption time; this layer is plain create/update/deactivate, no new business rules.
// ---------------------------------------------------------------------------

export type CreatePromoCodeInput = {
  code: string;
  type: PromoType;
  scope: PromoScope;
  status?: PromoStatus;
  value: bigint;
  maxDiscount?: bigint;
  minTransaction?: bigint;
  quota?: number;
  perUserLimit?: number;
  platformBornePercent?: number;
  startsAt: Date;
  endsAt: Date;
  /** Only meaningful when `scope` is `"store"`/`"category"` — see `eligibleBase`. */
  storeIds?: readonly string[];
  categoryIds?: readonly string[];
};

export async function createPromoCode(db: Database, input: CreatePromoCodeInput) {
  const existing = await db.query.promoCode.findFirst({ where: eq(promoCode.code, input.code) });
  if (existing) throw new ConflictError(`Promo code already exists: ${input.code}`);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(promoCode)
      .values({
        code: input.code,
        type: input.type,
        scope: input.scope,
        status: input.status,
        value: input.value,
        maxDiscount: input.maxDiscount,
        minTransaction: input.minTransaction ?? 0n,
        quota: input.quota,
        perUserLimit: input.perUserLimit,
        platformBornePercent: input.platformBornePercent ?? 100,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
      })
      .returning();

    if (input.storeIds && input.storeIds.length > 0) {
      await tx.insert(promoCodeStore).values(input.storeIds.map((storeId) => ({ promoCodeId: row.id, storeId })));
    }
    if (input.categoryIds && input.categoryIds.length > 0) {
      await tx
        .insert(promoCodeCategory)
        .values(input.categoryIds.map((categoryId) => ({ promoCodeId: row.id, categoryId })));
    }

    return row;
  });
}

export type UpdatePromoCodeInput = Partial<
  Pick<
    CreatePromoCodeInput,
    | "type"
    | "scope"
    | "status"
    | "value"
    | "maxDiscount"
    | "minTransaction"
    | "quota"
    | "perUserLimit"
    | "platformBornePercent"
    | "startsAt"
    | "endsAt"
  >
>;

/** Scalar fields only — store/category scoping is set once at creation, not editable here. */
export async function updatePromoCode(db: Database, promoCodeId: string, input: UpdatePromoCodeInput) {
  const [row] = await db.update(promoCode).set(input).where(eq(promoCode.id, promoCodeId)).returning();
  if (!row) throw new NotFoundError("promoCode", promoCodeId);
  return row;
}

export async function deactivatePromoCode(db: Database, promoCodeId: string) {
  const [row] = await db
    .update(promoCode)
    .set({ status: "disabled" })
    .where(eq(promoCode.id, promoCodeId))
    .returning();
  if (!row) throw new NotFoundError("promoCode", promoCodeId);
  return row;
}
