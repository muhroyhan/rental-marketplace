import { eq, count } from "drizzle-orm";
import type { db as Db } from "@/db/client";
import type { Executor } from "@/db/executor";
import { NotFoundError, ConflictError, UnauthorizedError, ValidationError } from "@/lib/errors";
import { user } from "@/db/schema/identity";
import {
  store,
  item,
  itemImage,
  itemRentalPrice,
  cancellationPolicy,
  cancellationPolicyTier,
  category,
  subcategory,
  unit,
  itemView,
  storeHour,
} from "./schema";
import { canPublishItem } from "./policy";
import { alwaysOpen } from "./open-hours";
import { recordAuditLog } from "@/modules/admin/service";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";

type Database = typeof Db;

type ItemRow = typeof item.$inferSelect;

/**
 * Review R2.1 — a vendor may only touch a store they own, checked HERE.
 *
 * These were the last write paths whose only guard lived in the Server Action
 * (`assertOwnsStore`/`assertOwnsItem` in `app/(vendor)/actions.ts`): `createItem` took a
 * `storeId` off the wire and inserted into it, `addItemImage`/`addRentalPriceTier`/
 * `publishItem` took an `itemId` and wrote to it, none of them receiving an owner identity at
 * all. One vendor editing another's catalogue was a single unguarded caller away.
 *
 * Shaped exactly like `order.service.assertVendorOwnsOrderLine`, deliberately — the two
 * modules should not have two different ideas of what "this vendor owns that" means.
 */
async function assertVendorOwnsStore(
  executor: Executor,
  storeId: string,
  vendorUserId: string,
): Promise<void> {
  const [storeRow] = await executor
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, storeId));
  if (!storeRow) throw new NotFoundError("store", storeId);
  if (storeRow.ownerId !== vendorUserId) {
    throw new UnauthorizedError("Vendor bukan pemilik toko ini");
  }
}

async function assertVendorOwnsItem(
  executor: Executor,
  itemId: string,
  vendorUserId: string,
): Promise<ItemRow> {
  const [row] = await executor.select().from(item).where(eq(item.id, itemId));
  if (!row) throw new NotFoundError("item", itemId);
  await assertVendorOwnsStore(executor, row.storeId, vendorUserId);
  return row;
}

/**
 * "Buka toko" is the moment the KYC gate actually bites — opening a store means taking on
 * vendor responsibilities (damaged goods, disputes, receiving payment), so the owner must
 * already be `isFullyVerified` (docs/decisions/docs-decisions-migrasi-model-vendor-kapabilitas.md).
 */
/**
 * Review R2.6 — `ownerId` is an AUTHENTICATED IDENTITY, never request input.
 *
 * A service cannot read a session, so it cannot enforce that itself; what it can do is make
 * the contract impossible to misread and keep the one gate it does own (`isFullyVerified`).
 * The caller's half is enforced at `app/(vendor)/actions.ts`, whose `createStoreSchema` is
 * `.strict()` so an `ownerId` smuggled into the payload is REJECTED rather than silently
 * stripped — the distinction matters the moment untrusted JSON reaches this path.
 */
export async function createStore(
  db: Database,
  input: {
    ownerId: string;
    name: string;
    slug: string;
    city: string;
    province: string;
    /** Fase 14 pinpoint — optional; a store created without it just has no `location` (the generated column) yet. */
    latitude?: number;
    longitude?: number;
  },
) {
  const owner = await db.query.user.findFirst({ where: eq(user.id, input.ownerId) });
  if (!owner) throw new NotFoundError("user", input.ownerId);
  if (!owner.isFullyVerified) {
    throw new ConflictError("Selesaikan verifikasi identitas terlebih dahulu di /account/verify-identity");
  }

  const existing = await db.query.store.findFirst({ where: eq(store.slug, input.slug) });
  if (existing) throw new ConflictError(`Store slug already taken: ${input.slug}`);

  return db.transaction(async (tx) => {
    const [created] = await tx.insert(store).values(input).returning();

    // A store with NO `store_hour` rows is not "open all the time" — it is a store the
    // open-hours engine reports as never having been open. `openHoursCutoff` walks back
    // 4000 days looking for a window, finds none, and returns `null`; `runAutoCancel`
    // reads that as "nothing can be overdue yet" and skips the line. Since both
    // `standard` auto-cancel rules are `openHoursOnly` and `standard` is the DEFAULT
    // booking type, a store created without hours could never auto-cancel an
    // unconfirmed order — it sat in `awaitingConfirmation` with the renter's money
    // captured, indefinitely.
    //
    // Seeded in the same transaction as the store: a store that exists without hours is
    // exactly the broken state this prevents, so it must never be observable. Open
    // every day is the permissive default; a real hours editor (audit U1.3) narrows it
    // later, and narrowing only ever makes auto-cancel later, never absent.
    await tx.insert(storeHour).values(
      alwaysOpen().map((hour) => ({
        storeId: created.id,
        dayOfWeek: hour.dayOfWeek,
        opensAt: hour.opensAt,
        closesAt: hour.closesAt,
        isClosed: hour.isClosed,
      })),
    );

    return created;
  });
}

/**
 * Fase 14 — set/update a store's pinpoint after creation. Deliberately narrow (just the
 * two coordinates): a vendor moving their whole address is a bigger event than this form
 * needs to model, and `location` (the generated column radius search filters on) recomputes
 * from these automatically — nothing else to touch.
 */
export async function updateStoreLocation(
  db: Database,
  storeId: string,
  input: { latitude: number; longitude: number; vendorUserId: string },
) {
  await assertVendorOwnsStore(db, storeId, input.vendorUserId);

  if (input.latitude < -90 || input.latitude > 90) throw new ValidationError("Latitude harus -90..90");
  if (input.longitude < -180 || input.longitude > 180) throw new ValidationError("Longitude harus -180..180");

  const [row] = await db
    .update(store)
    .set({ latitude: input.latitude, longitude: input.longitude, updatedAt: new Date() })
    .where(eq(store.id, storeId))
    .returning();
  if (!row) throw new NotFoundError("store", storeId);
  return row;
}

/**
 * Item wizard step 1: base info + policy + unit. Item starts unpublished.
 *
 * `weightKg`/`volumeM3`/`bookingType` are widened in here (UI plan §13) — they already
 * exist as columns with defaults (0 / 0 / "standard"), and are already read downstream by
 * `selectFleet` and the auto-cancel matrix respectively. Omitting them from this input type
 * was never a deliberate M1 scope cut, just a gap in Fase 2's wizard step 1 — every item
 * created through it defaulted to 0kg/0m³, which `selectFleet` cannot meaningfully choose a
 * fleet for. All three stay optional so no existing caller changes behaviour.
 */
export async function createItem(
  db: Database,
  input: {
    /** The acting vendor, from an authenticated session — never a client-supplied field (R2.1). */
    vendorUserId: string;
    storeId: string;
    subcategoryId: string;
    unitId: string;
    cancellationPolicyId: string;
    name: string;
    slug: string;
    description?: string;
    quantity: number;
    deposit: bigint;
    replacementValue: bigint;
    operatorIncluded?: boolean;
    weightKg?: number;
    volumeM3?: number;
    bookingType?: "instant" | "standard" | "delay";
  },
) {
  const { vendorUserId, ...values } = input;
  await assertVendorOwnsStore(db, values.storeId, vendorUserId);

  const [created] = await db.insert(item).values(values).returning();
  return created;
}

/**
 * Item wizard step 2: images.
 *
 * An object parameter rather than the previous `(db, itemId, url, sortOrder)`: adding
 * `vendorUserId` as a fourth positional string next to `url` would make a transposed pair of
 * arguments typecheck cleanly and fail silently at runtime. Named fields make that a compile
 * error instead.
 */
export async function addItemImage(
  db: Database,
  input: { itemId: string; url: string; vendorUserId: string; sortOrder?: number },
) {
  await assertVendorOwnsItem(db, input.itemId, input.vendorUserId);

  const [row] = await db
    .insert(itemImage)
    .values({ itemId: input.itemId, url: input.url, sortOrder: input.sortOrder ?? 0 })
    .returning();
  return row;
}

/** Item wizard step 3: tiered rental price — flat per-unit price for a duration range (plan §6). */
export async function addRentalPriceTier(
  db: Database,
  itemId: string,
  input: {
    vendorUserId: string;
    minDurationHours: number;
    maxDurationHours?: number;
    pricePerUnit: bigint;
  },
) {
  const { vendorUserId, ...tier } = input;
  await assertVendorOwnsItem(db, itemId, vendorUserId);

  const [row] = await db.insert(itemRentalPrice).values({ itemId, ...tier }).returning();
  return row;
}

/**
 * Item wizard step 4: publish, gated by canPublishItem.
 *
 * `vendorUserId` is positional here, matching `unpublishItem(db, itemId, adminId)` — the same
 * shape for the same kind of argument, so the two read alike.
 */
export async function publishItem(db: Database, itemId: string, vendorUserId: string) {
  await assertVendorOwnsItem(db, itemId, vendorUserId);

  const found = await db.query.item.findFirst({ where: eq(item.id, itemId) });
  if (!found) throw new NotFoundError("item", itemId);

  const storeRow = await db.query.store.findFirst({ where: eq(store.id, found.storeId) });
  if (!storeRow) throw new NotFoundError("store", found.storeId);

  const [{ imageCount }] = await db.select({ imageCount: count() }).from(itemImage).where(eq(itemImage.itemId, itemId));
  const [{ tierCount }] = await db
    .select({ tierCount: count() })
    .from(itemRentalPrice)
    .where(eq(itemRentalPrice.itemId, itemId));

  const guard = canPublishItem({
    storeIsActive: storeRow.isActive,
    imageCount: Number(imageCount),
    rentalPriceTierCount: Number(tierCount),
  });

  if (!guard.ok) {
    throw new ConflictError(`Tidak bisa mempublikasikan item: ${guard.reasons.join(", ")}`);
  }

  const [updated] = await db.update(item).set({ isPublished: true, updatedAt: new Date() }).where(eq(item.id, itemId)).returning();
  return updated;
}

/** Admin moderation: take an item off the public catalog. No guard beyond existing — unlike `publishItem`, there is no "may not un-publish" state. */
export async function unpublishItem(db: Database, itemId: string, adminId: string) {
  const [updated] = await db
    .update(item)
    .set({ isPublished: false, updatedAt: new Date() })
    .where(eq(item.id, itemId))
    .returning();
  if (!updated) throw new NotFoundError("item", itemId);

  await recordAuditLog(db, { actorId: adminId, action: "item.unpublish", targetType: "item", targetId: itemId });
  return updated;
}

export async function createCancellationPolicy(
  db: Database,
  input: { name: string; type: "no_cancellation" | "immediate_14_days" | "immediate_7_days" | "last_minute" },
) {
  const [row] = await db.insert(cancellationPolicy).values(input).returning();
  return row;
}

// ---------------------------------------------------------------------------
// Master data (sisa Fase 13, non-financial) — cross-vendor lookups an admin edits.
//
// Plain create/update/delete, no new business rules — the same "CRUD polos" the promo
// master (Fase 13) already established. Delete is guarded by letting the FK violation
// surface as a `ConflictError` rather than pre-checking usage: a live item/policy tier
// referencing the row is exactly what `onDelete: "restrict"`/cascade already enforce at
// the database, and a second check here could only drift out of sync with it.
// ---------------------------------------------------------------------------

async function catchForeignKeyViolation<T>(run: () => Promise<T>, message: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.FOREIGN_KEY_VIOLATION) {
      throw new ConflictError(message);
    }
    throw error;
  }
}

export async function createCategory(db: Database, input: { name: string; slug: string }) {
  const existing = await db.query.category.findFirst({ where: eq(category.slug, input.slug) });
  if (existing) throw new ConflictError(`Category slug already taken: ${input.slug}`);

  const [row] = await db.insert(category).values(input).returning();
  return row;
}

export async function updateCategory(
  db: Database,
  categoryId: string,
  input: { name?: string; slug?: string },
) {
  const [row] = await db.update(category).set(input).where(eq(category.id, categoryId)).returning();
  if (!row) throw new NotFoundError("category", categoryId);
  return row;
}

/** Cascades to its subcategories (schema default) — refused by FK if any of those still has an item. */
export async function deleteCategory(db: Database, categoryId: string) {
  return catchForeignKeyViolation(
    async () => {
      const [row] = await db.delete(category).where(eq(category.id, categoryId)).returning();
      if (!row) throw new NotFoundError("category", categoryId);
      return row;
    },
    "Kategori ini masih dipakai oleh item yang ada — pindahkan itemnya dulu",
  );
}

export async function createSubcategory(
  db: Database,
  input: { categoryId: string; name: string; slug: string },
) {
  const existing = await db.query.subcategory.findFirst({ where: eq(subcategory.slug, input.slug) });
  if (existing) throw new ConflictError(`Subcategory slug already taken: ${input.slug}`);

  const [row] = await db.insert(subcategory).values(input).returning();
  return row;
}

export async function updateSubcategory(
  db: Database,
  subcategoryId: string,
  input: { categoryId?: string; name?: string; slug?: string },
) {
  const [row] = await db
    .update(subcategory)
    .set(input)
    .where(eq(subcategory.id, subcategoryId))
    .returning();
  if (!row) throw new NotFoundError("subcategory", subcategoryId);
  return row;
}

export async function deleteSubcategory(db: Database, subcategoryId: string) {
  return catchForeignKeyViolation(
    async () => {
      const [row] = await db.delete(subcategory).where(eq(subcategory.id, subcategoryId)).returning();
      if (!row) throw new NotFoundError("subcategory", subcategoryId);
      return row;
    },
    "Sub-kategori ini masih dipakai oleh item yang ada — pindahkan itemnya dulu",
  );
}

export async function createUnit(db: Database, input: { name: string }) {
  const [row] = await db.insert(unit).values(input).returning();
  return row;
}

export async function updateUnit(db: Database, unitId: string, input: { name: string }) {
  const [row] = await db.update(unit).set(input).where(eq(unit.id, unitId)).returning();
  if (!row) throw new NotFoundError("unit", unitId);
  return row;
}

export async function deleteUnit(db: Database, unitId: string) {
  return catchForeignKeyViolation(
    async () => {
      const [row] = await db.delete(unit).where(eq(unit.id, unitId)).returning();
      if (!row) throw new NotFoundError("unit", unitId);
      return row;
    },
    "Satuan ini masih dipakai oleh item yang ada",
  );
}

export async function updateCancellationPolicy(
  db: Database,
  policyId: string,
  input: {
    name?: string;
    type?: "no_cancellation" | "immediate_14_days" | "immediate_7_days" | "last_minute";
  },
) {
  const [row] = await db
    .update(cancellationPolicy)
    .set(input)
    .where(eq(cancellationPolicy.id, policyId))
    .returning();
  if (!row) throw new NotFoundError("cancellationPolicy", policyId);
  return row;
}

export async function deleteCancellationPolicy(db: Database, policyId: string) {
  return catchForeignKeyViolation(
    async () => {
      const [row] = await db
        .delete(cancellationPolicy)
        .where(eq(cancellationPolicy.id, policyId))
        .returning();
      if (!row) throw new NotFoundError("cancellationPolicy", policyId);
      return row;
    },
    "Kebijakan ini masih dipakai oleh item yang ada",
  );
}

/** §7.1's refund matrix, one row per tier boundary. Stored as data so admins edit it without a deploy. */
export async function createCancellationPolicyTier(
  db: Database,
  input: { policyId: string; minHoursBeforeStart: number; refundPercent: number },
) {
  const [row] = await db.insert(cancellationPolicyTier).values(input).returning();
  return row;
}

export async function updateCancellationPolicyTier(
  db: Database,
  tierId: string,
  input: { minHoursBeforeStart?: number; refundPercent?: number },
) {
  const [row] = await db
    .update(cancellationPolicyTier)
    .set(input)
    .where(eq(cancellationPolicyTier.id, tierId))
    .returning();
  if (!row) throw new NotFoundError("cancellationPolicyTier", tierId);
  return row;
}

export async function deleteCancellationPolicyTier(db: Database, tierId: string) {
  const [row] = await db
    .delete(cancellationPolicyTier)
    .where(eq(cancellationPolicyTier.id, tierId))
    .returning();
  if (!row) throw new NotFoundError("cancellationPolicyTier", tierId);
  return row;
}

/**
 * Fase 14 — "recently viewed" signal. Fire-and-forget from the item detail page: one row
 * per view, no dedup, no update-in-place. `listRecentlyViewedItems` (queries.ts) collapses
 * repeats to the latest per item at READ time — keeping every view is what lets "popular"
 * (Fase 14 decision, see `integrations/search`) count total views later without this write
 * path needing to know that a future reader will want that.
 *
 * Logged-in only (see `item_view`'s own schema comment) — silently a no-op is wrong for a
 * signed-out visitor, so callers gate this on `session` existing, not on this function.
 */
export async function recordItemView(db: Database, input: { itemId: string; userId: string }) {
  await db.insert(itemView).values(input);
}
