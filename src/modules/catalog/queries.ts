import { and, desc, eq, gte, ilike, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import {
  store,
  category,
  subcategory,
  unit,
  cancellationPolicy,
  cancellationPolicyTier,
  item,
  itemImage,
  itemRentalPrice,
  itemView,
} from "@/db/schema/catalog";
import { orderLine } from "@/db/schema/order";
import { canPublishItem } from "./policy";
import type { Rupiah } from "@/lib/money";

/**
 * Read-only queries feeding the public catalog UI (mirrors `notification/queries.ts`'s
 * pattern). None of these existed in the Fase 0-8 backend — `catalog/service.ts` is
 * write/wizard-only.
 */

export type ItemSummary = {
  id: string;
  slug: string;
  name: string;
  city: string;
  province: string;
  storeId: string;
  storeSlug: string;
  storeName: string;
  imageUrl: string | null;
  cheapestPrice: Rupiah | null;
  /**
   * Populated only by a caller that explicitly fetched it (audit U1.5) — `listItems`/
   * `listItems` leaves it `undefined`, the search page merges in `getStoreRating` per
   * unique store after the fact. `null` inside means the store itself has zero reviews
   * yet, mirroring `getStoreRating`'s own null-vs-zero convention — `ItemGrid` renders a
   * badge only when this is present AND non-null.
   */
  storeRating?: { overall: number; count: number } | null;
  /**
   * Design audit (Phase 6.5 finding #3) — "kali disewa" card metadata. Same opt-in
   * convention as `storeRating`: `undefined` unless a caller merged in `getRentedCounts`,
   * `0` is a real, displayable count (unlike ratings, zero rentals isn't hidden — it just
   * doesn't render the line at all, same effect via the `> 0` check at the call site).
   */
  rentedCount?: number;
};

export type Category = { id: string; name: string; slug: string };
export type Subcategory = { id: string; categoryId: string; name: string; slug: string };

export type ItemDetail = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  quantity: number;
  deposit: Rupiah;
  replacementValue: Rupiah;
  operatorIncluded: boolean;
  bookingType: "instant" | "standard" | "delay";
  isPublished: boolean;
  updatedAt: Date;
  storeId: string;
  storeSlug: string;
  storeName: string;
  storeCity: string;
  storeProvince: string;
  /** Design audit (Phase 6.5 finding #5) — trust-layer "Bergabung sejak" on item detail. */
  storeCreatedAt: Date;
  images: { url: string; sortOrder: number }[];
  rentalPriceTiers: {
    minDurationHours: number;
    maxDurationHours: number | null;
    billingUnitHours: number;
    pricePerUnit: Rupiah;
  }[];
  cancellationPolicy: {
    name: string;
    type: "no_cancellation" | "immediate_14_days" | "immediate_7_days" | "last_minute";
    tiers: { minHoursBeforeStart: number; refundPercent: number }[];
  } | null;
};

export type StoreDetail = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  city: string;
  province: string;
  /** Design audit (Phase 6.5 finding #5) — trust-layer "Bergabung sejak" on the store header. */
  createdAt: Date;
};

/**
 * A renter must never be able to reach an unpublished item or an inactive store's items.
 * Shared with the search integration rather than duplicating visibility rules (UI plan §10).
 */
/** Exported so `integrations/search`'s Postgres driver applies the exact same visibility rule, not a re-derived copy. */
export function publishedItemFilter(): SQL {
  return and(eq(item.isPublished, true), eq(store.isActive, true))!;
}

export async function listCategories(executor: Executor): Promise<Category[]> {
  return executor.select().from(category).orderBy(category.name);
}

export async function listSubcategories(executor: Executor, categoryId: string): Promise<Subcategory[]> {
  return executor
    .select()
    .from(subcategory)
    .where(eq(subcategory.categoryId, categoryId))
    .orderBy(subcategory.name);
}

type ListFilter = {
  categorySlug?: string;
  storeId?: string;
  city?: string;
  minPrice?: Rupiah;
  maxPrice?: Rupiah;
  cursor?: string;
  limit?: number;
};

/**
 * Shared listing implementation. Full-text search is owned by `integrations/search`; keeping
 * a second catalog-side implementation made the two paths able to drift (audit U1.25).
 *
 * Pagination cursor is the last row's `updatedAt` in epoch milliseconds. Two items sharing
 * the exact same millisecond would make one skip a page — acceptable at M1's scale, not
 * worth a compound keyset cursor yet.
 */
async function queryItems(
  executor: Executor,
  filter: ListFilter,
  extra?: SQL,
): Promise<{ items: ItemSummary[]; nextCursor: string | null }> {
  const limit = filter.limit ?? 24;

  const conditions = [publishedItemFilter()];
  if (filter.categorySlug) conditions.push(eq(category.slug, filter.categorySlug));
  if (filter.storeId) conditions.push(eq(item.storeId, filter.storeId));
  if (filter.city) conditions.push(ilike(store.city, `%${filter.city}%`));
  if (filter.cursor) conditions.push(lt(item.updatedAt, new Date(Number(filter.cursor))));
  if (extra) conditions.push(extra);

  const priceHaving: SQL[] = [];
  if (filter.minPrice !== undefined) priceHaving.push(gte(sql`min(${itemRentalPrice.pricePerUnit})`, filter.minPrice));
  if (filter.maxPrice !== undefined) priceHaving.push(lte(sql`min(${itemRentalPrice.pricePerUnit})`, filter.maxPrice));

  const rows = await executor
    .select({
      id: item.id,
      slug: item.slug,
      name: item.name,
      updatedAt: item.updatedAt,
      storeId: store.id,
      storeSlug: store.slug,
      storeName: store.name,
      city: store.city,
      province: store.province,
      cheapestPrice: sql<string | null>`min(${itemRentalPrice.pricePerUnit})`,
    })
    .from(item)
    .innerJoin(store, eq(item.storeId, store.id))
    .innerJoin(subcategory, eq(item.subcategoryId, subcategory.id))
    .innerJoin(category, eq(subcategory.categoryId, category.id))
    .leftJoin(itemRentalPrice, eq(itemRentalPrice.itemId, item.id))
    .where(and(...conditions))
    .groupBy(item.id, store.id)
    .having(priceHaving.length > 0 ? and(...priceHaving) : undefined)
    .orderBy(desc(item.updatedAt))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].updatedAt.getTime().toString() : null;

  if (page.length === 0) return { items: [], nextCursor: null };

  const images = await executor
    .select({ itemId: itemImage.itemId, url: itemImage.url })
    .from(itemImage)
    .where(inArray(itemImage.itemId, page.map((row) => row.id)))
    .orderBy(itemImage.sortOrder);
  const imageByItem = new Map<string, string>();
  for (const image of images) if (!imageByItem.has(image.itemId)) imageByItem.set(image.itemId, image.url);

  return {
    items: page.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      city: row.city,
      province: row.province,
      storeId: row.storeId,
      storeSlug: row.storeSlug,
      storeName: row.storeName,
      imageUrl: imageByItem.get(row.id) ?? null,
      cheapestPrice: row.cheapestPrice === null ? null : BigInt(row.cheapestPrice),
    })),
    nextCursor,
  };
}

export async function listItems(
  executor: Executor,
  filter: ListFilter,
): Promise<{ items: ItemSummary[]; nextCursor: string | null }> {
  return queryItems(executor, filter);
}

/** Returns `null` for a draft item — a renter must never view an unpublished item directly. */
export async function getItemBySlug(executor: Executor, slug: string): Promise<ItemDetail | null> {
  const [row] = await executor
    .select({
      id: item.id,
      slug: item.slug,
      name: item.name,
      description: item.description,
      quantity: item.quantity,
      deposit: item.deposit,
      replacementValue: item.replacementValue,
      operatorIncluded: item.operatorIncluded,
      bookingType: item.bookingType,
      isPublished: item.isPublished,
      updatedAt: item.updatedAt,
      cancellationPolicyId: item.cancellationPolicyId,
      storeId: store.id,
      storeSlug: store.slug,
      storeName: store.name,
      storeCity: store.city,
      storeProvince: store.province,
      storeCreatedAt: store.createdAt,
    })
    .from(item)
    .innerJoin(store, eq(item.storeId, store.id))
    .where(and(eq(item.slug, slug), eq(item.isPublished, true), eq(store.isActive, true)));

  if (!row) return null;

  const [images, tiers, policy] = await Promise.all([
    executor
      .select({ url: itemImage.url, sortOrder: itemImage.sortOrder })
      .from(itemImage)
      .where(eq(itemImage.itemId, row.id))
      .orderBy(itemImage.sortOrder),
    executor
      .select({
        minDurationHours: itemRentalPrice.minDurationHours,
        maxDurationHours: itemRentalPrice.maxDurationHours,
        billingUnitHours: itemRentalPrice.billingUnitHours,
        pricePerUnit: itemRentalPrice.pricePerUnit,
      })
      .from(itemRentalPrice)
      .where(eq(itemRentalPrice.itemId, row.id)),
    executor
      .select({ name: cancellationPolicy.name, type: cancellationPolicy.type })
      .from(cancellationPolicy)
      .where(eq(cancellationPolicy.id, row.cancellationPolicyId)),
  ]);

  return {
    ...row,
    images,
    rentalPriceTiers: tiers,
    cancellationPolicy: policy[0]
      ? {
          ...policy[0],
          tiers: await executor
            .select({ minHoursBeforeStart: cancellationPolicyTier.minHoursBeforeStart, refundPercent: cancellationPolicyTier.refundPercent })
            .from(cancellationPolicyTier)
            .where(eq(cancellationPolicyTier.policyId, row.cancellationPolicyId))
            .orderBy(desc(cancellationPolicyTier.minHoursBeforeStart)),
        }
      : null,
  };
}

export async function getStoreBySlug(executor: Executor, slug: string): Promise<StoreDetail | null> {
  const [row] = await executor
    .select({
      id: store.id,
      slug: store.slug,
      name: store.name,
      description: store.description,
      city: store.city,
      province: store.province,
      createdAt: store.createdAt,
    })
    .from(store)
    .where(and(eq(store.slug, slug), eq(store.isActive, true)));

  return row ?? null;
}

export type StoreTrustStats = { publishedItemCount: number; completedRentalCount: number };

/**
 * Design audit (Phase 6.5 finding #5) — the store trust layer's two REAL, verifiable
 * signals beyond the review rating (`getStoreRating`, `modules/dispute/review.ts`): how
 * much the store has actually published, and how many rentals it has actually completed.
 * Deliberately does NOT invent a tier/badge ("Power Merchant") or a response-rate number —
 * neither exists anywhere in the schema, and fabricating one would be a fake trust signal
 * on a page whose whole point is trust.
 */
export async function getStoreTrustStats(executor: Executor, storeId: string): Promise<StoreTrustStats> {
  const [[publishedRow], [rentalRow]] = await Promise.all([
    executor
      .select({ count: sql<string>`count(*)` })
      .from(item)
      .where(and(eq(item.storeId, storeId), eq(item.isPublished, true))),
    executor
      .select({ count: sql<string>`count(*)` })
      .from(orderLine)
      .where(and(eq(orderLine.storeId, storeId), inArray(orderLine.status, ["completed", "returned"]))),
  ]);

  return {
    publishedItemCount: Number(publishedRow?.count ?? 0),
    completedRentalCount: Number(rentalRow?.count ?? 0),
  };
}

/**
 * Design audit (Phase 6.5 finding #3) — "kali disewa" card metadata, one round trip per
 * page for however many items are on it (same batching shape as `getStoreRating`'s callers:
 * fetch by id set, merge onto `ItemSummary` at the call site). Counts completed rentals per
 * item, not per store — a store's total (`getStoreTrustStats`) and an individual item's
 * count are different numbers.
 */
export async function getRentedCounts(executor: Executor, itemIds: string[]): Promise<Map<string, number>> {
  if (itemIds.length === 0) return new Map();

  const rows = await executor
    .select({ itemId: orderLine.itemId, count: sql<string>`count(*)` })
    .from(orderLine)
    .where(and(inArray(orderLine.itemId, itemIds), inArray(orderLine.status, ["completed", "returned"])))
    .groupBy(orderLine.itemId);

  return new Map(rows.map((row) => [row.itemId, Number(row.count)]));
}

/** Feeds `app/sitemap.ts`'s store entries — active stores only, same visibility rule as everything else here. */
export async function listPublicStoreSlugs(executor: Executor): Promise<{ slug: string; updatedAt: Date }[]> {
  return executor
    .select({ slug: store.slug, updatedAt: store.updatedAt })
    .from(store)
    .where(eq(store.isActive, true));
}

// ---------------------------------------------------------------------------
// Vendor-facing reads (UI plan §13) — unlike everything above, these are NOT
// public-visibility-filtered: a vendor sees their own store/items regardless of
// isActive/isPublished, since that is exactly what the dashboard is for.
// ---------------------------------------------------------------------------

export type VendorStore = typeof store.$inferSelect;

export async function listStoresForOwner(executor: Executor, ownerId: string): Promise<VendorStore[]> {
  return executor.select().from(store).where(eq(store.ownerId, ownerId));
}

export type StoreOption = { id: string; name: string; city: string };

/** Admin-wide store picker (promo scope, sisa Fase 13) — every store, not one owner's. */
export async function listAllStoresForAdmin(executor: Executor): Promise<StoreOption[]> {
  return executor.select({ id: store.id, name: store.name, city: store.city }).from(store).orderBy(store.name);
}

/**
 * Ownership lookup for `store`-scoped mutations (`createItem`, and anything else keyed by
 * `storeId`) — `catalog.service` does not check `store.ownerId` itself (same class of gap
 * as `cart.service`'s three unchecked mutations, UI plan §2.1), so the Server Action layer
 * must resolve this before trusting a client-supplied `storeId`.
 */
export async function getStoreOwner(executor: Executor, storeId: string): Promise<string | null> {
  const [row] = await executor.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, storeId));
  return row?.ownerId ?? null;
}

/**
 * Ownership lookup for `item`-scoped mutations (`addItemImage`, `addRentalPriceTier`,
 * `publishItem`) — same reasoning as `getStoreOwner`, one join further.
 */
export async function getItemOwner(
  executor: Executor,
  itemId: string,
): Promise<{ storeId: string; ownerId: string } | null> {
  const [row] = await executor
    .select({ storeId: item.storeId, ownerId: store.ownerId })
    .from(item)
    .innerJoin(store, eq(item.storeId, store.id))
    .where(eq(item.id, itemId));
  return row ?? null;
}

export type VendorItemSummary = {
  id: string;
  slug: string;
  name: string;
  isPublished: boolean;
  quantity: number;
  imageUrl: string | null;
  cheapestPrice: Rupiah | null;
};

/** Every item for one store, published or not — the vendor's own `/vendor/items` list. */
export async function listItemsForStore(
  executor: Executor,
  input: { storeId: string; includeUnpublished?: boolean },
): Promise<VendorItemSummary[]> {
  const conditions = [eq(item.storeId, input.storeId)];
  if (input.includeUnpublished === false) conditions.push(eq(item.isPublished, true));

  const rows = await executor
    .select({
      id: item.id,
      slug: item.slug,
      name: item.name,
      isPublished: item.isPublished,
      quantity: item.quantity,
      cheapestPrice: sql<string | null>`min(${itemRentalPrice.pricePerUnit})`,
    })
    .from(item)
    .leftJoin(itemRentalPrice, eq(itemRentalPrice.itemId, item.id))
    .where(and(...conditions))
    .groupBy(item.id)
    .orderBy(desc(item.updatedAt));

  if (rows.length === 0) return [];

  const images = await executor
    .select({ itemId: itemImage.itemId, url: itemImage.url })
    .from(itemImage)
    .where(inArray(itemImage.itemId, rows.map((row) => row.id)))
    .orderBy(itemImage.sortOrder);
  const imageByItem = new Map<string, string>();
  for (const image of images) if (!imageByItem.has(image.itemId)) imageByItem.set(image.itemId, image.url);

  return rows.map((row) => ({
    ...row,
    imageUrl: imageByItem.get(row.id) ?? null,
    cheapestPrice: row.cheapestPrice === null ? null : BigInt(row.cheapestPrice),
  }));
}

export type ItemEditState = {
  id: string;
  storeId: string;
  subcategoryId: string;
  unitId: string;
  cancellationPolicyId: string;
  name: string;
  slug: string;
  description: string | null;
  quantity: number;
  deposit: Rupiah;
  replacementValue: Rupiah;
  operatorIncluded: boolean;
  isPublished: boolean;
  images: { id: string; url: string; sortOrder: number }[];
  rentalPriceTiers: {
    id: string;
    minDurationHours: number;
    maxDurationHours: number | null;
    billingUnitHours: number;
    pricePerUnit: Rupiah;
  }[];
  /**
   * Computed with the SAME `canPublishItem` the publish step itself runs — a preview
   * checklist the wizard can show before the vendor clicks publish, not a second guess at
   * the rule. `publishItem` still re-checks this at write time; this is display-only.
   */
  canPublish: { ok: true } | { ok: false; reasons: string[] };
};

/** Resumes the item wizard at whichever step is incomplete. `null` if the item does not exist. */
export async function getItemForEdit(executor: Executor, itemId: string): Promise<ItemEditState | null> {
  const [itemRow] = await executor.select().from(item).where(eq(item.id, itemId));
  if (!itemRow) return null;

  const [storeRow] = await executor.select({ isActive: store.isActive }).from(store).where(eq(store.id, itemRow.storeId));

  const [images, tiers] = await Promise.all([
    executor
      .select({ id: itemImage.id, url: itemImage.url, sortOrder: itemImage.sortOrder })
      .from(itemImage)
      .where(eq(itemImage.itemId, itemId))
      .orderBy(itemImage.sortOrder),
    executor
      .select({
        id: itemRentalPrice.id,
        minDurationHours: itemRentalPrice.minDurationHours,
        maxDurationHours: itemRentalPrice.maxDurationHours,
        billingUnitHours: itemRentalPrice.billingUnitHours,
        pricePerUnit: itemRentalPrice.pricePerUnit,
      })
      .from(itemRentalPrice)
      .where(eq(itemRentalPrice.itemId, itemId)),
  ]);

  return {
    id: itemRow.id,
    storeId: itemRow.storeId,
    subcategoryId: itemRow.subcategoryId,
    unitId: itemRow.unitId,
    cancellationPolicyId: itemRow.cancellationPolicyId,
    name: itemRow.name,
    slug: itemRow.slug,
    description: itemRow.description,
    quantity: itemRow.quantity,
    deposit: itemRow.deposit,
    replacementValue: itemRow.replacementValue,
    operatorIncluded: itemRow.operatorIncluded,
    isPublished: itemRow.isPublished,
    images,
    rentalPriceTiers: tiers,
    canPublish: canPublishItem({
      storeIsActive: storeRow?.isActive ?? false,
      imageCount: images.length,
      rentalPriceTierCount: tiers.length,
    }),
  };
}

export type AdminItemSummary = {
  id: string;
  slug: string;
  name: string;
  isPublished: boolean;
  storeName: string;
  updatedAt: Date;
};

/**
 * `(admin)/items` moderation queue — every item regardless of publish/store-active state,
 * unlike renter-facing listing queries, which are visibility-filtered on purpose.
 */
export async function listAllItemsForAdmin(
  executor: Executor,
  input: { cursor?: string; limit?: number } = {},
): Promise<{ items: AdminItemSummary[]; nextCursor: string | null }> {
  const limit = input.limit ?? 50;
  const conditions = input.cursor ? [lt(item.updatedAt, new Date(Number(input.cursor)))] : [];

  const rows = await executor
    .select({
      id: item.id,
      slug: item.slug,
      name: item.name,
      isPublished: item.isPublished,
      storeName: store.name,
      updatedAt: item.updatedAt,
    })
    .from(item)
    .innerJoin(store, eq(item.storeId, store.id))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(item.updatedAt))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].updatedAt.getTime().toString() : null;
  return { items: page, nextCursor };
}

export type UnitOption = { id: string; name: string };
export type CancellationPolicyOption = { id: string; name: string; type: string };

/** Wizard step-1 dropdown data — small, static-ish taxonomy tables. */
export async function listUnits(executor: Executor): Promise<UnitOption[]> {
  return executor.select({ id: unit.id, name: unit.name }).from(unit).orderBy(unit.name);
}

export async function listCancellationPolicies(executor: Executor): Promise<CancellationPolicyOption[]> {
  return executor
    .select({ id: cancellationPolicy.id, name: cancellationPolicy.name, type: cancellationPolicy.type })
    .from(cancellationPolicy)
    .orderBy(cancellationPolicy.name);
}

// ---------------------------------------------------------------------------
// Master data admin reads (sisa Fase 13) — no visibility filter; an admin edits the
// lookups every store/item draws from, not a renter-facing view of them.
// ---------------------------------------------------------------------------

export type CategoryWithSubcategories = Category & { subcategories: Subcategory[] };

/** `(admin)/categories` — every category with its subcategories nested, in one round trip. */
/**
 * Fase 14 — "recently viewed", for a signed-in renter. Distinct items, most-recently-viewed
 * first — `item_view` keeps one row per view (no dedup on write, see its schema comment),
 * so the collapse to "latest per item" happens here, at read time.
 *
 * Deliberately its own query, not a `SearchProvider` sort: "recent" restricts the result
 * set to exactly what one viewer looked at, which changes the WHERE clause, not just the
 * ORDER BY — a fundamentally different shape from ranking the whole public catalog.
 */
export async function listRecentlyViewedItems(
  executor: Executor,
  input: { userId: string; limit?: number },
): Promise<ItemSummary[]> {
  const limit = input.limit ?? 12;

  const viewedRows = await executor
    .select({ itemId: itemView.itemId, lastViewedAt: sql<Date>`max(${itemView.viewedAt})` })
    .from(itemView)
    .where(eq(itemView.userId, input.userId))
    .groupBy(itemView.itemId)
    .orderBy(sql`max(${itemView.viewedAt}) DESC`)
    .limit(limit);
  if (viewedRows.length === 0) return [];

  const itemIds = viewedRows.map((row) => row.itemId);
  const rows = await executor
    .select({
      id: item.id,
      slug: item.slug,
      name: item.name,
      storeId: store.id,
      storeSlug: store.slug,
      storeName: store.name,
      city: store.city,
      province: store.province,
      cheapestPrice: sql<string | null>`min(${itemRentalPrice.pricePerUnit})`,
    })
    .from(item)
    .innerJoin(store, eq(item.storeId, store.id))
    .leftJoin(itemRentalPrice, eq(itemRentalPrice.itemId, item.id))
    .where(and(inArray(item.id, itemIds), publishedItemFilter()))
    .groupBy(item.id, store.id);

  const images = await executor
    .select({ itemId: itemImage.itemId, url: itemImage.url })
    .from(itemImage)
    .where(inArray(itemImage.itemId, itemIds))
    .orderBy(itemImage.sortOrder);
  const imageByItem = new Map<string, string>();
  for (const image of images) if (!imageByItem.has(image.itemId)) imageByItem.set(image.itemId, image.url);

  const byId = new Map(rows.map((row) => [row.id, row]));
  // Order follows `viewedRows` (most recent first), not the SQL result order — a view of
  // an item that has since been unpublished is silently dropped rather than erroring.
  return viewedRows
    .map((v) => byId.get(v.itemId))
    .filter((row): row is NonNullable<typeof row> => row !== undefined)
    .map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      city: row.city,
      province: row.province,
      storeId: row.storeId,
      storeSlug: row.storeSlug,
      storeName: row.storeName,
      imageUrl: imageByItem.get(row.id) ?? null,
      cheapestPrice: row.cheapestPrice === null ? null : BigInt(row.cheapestPrice),
    }));
}

export async function listCategoriesWithSubcategories(
  executor: Executor,
): Promise<CategoryWithSubcategories[]> {
  const [categories, allSubcategories] = await Promise.all([
    executor.select().from(category).orderBy(category.name),
    executor.select().from(subcategory).orderBy(subcategory.name),
  ]);

  const byCategory = new Map<string, Subcategory[]>();
  for (const sub of allSubcategories) {
    const list = byCategory.get(sub.categoryId) ?? [];
    list.push(sub);
    byCategory.set(sub.categoryId, list);
  }

  return categories.map((cat) => ({ ...cat, subcategories: byCategory.get(cat.id) ?? [] }));
}

export type CancellationPolicyTierRow = {
  id: string;
  policyId: string;
  minHoursBeforeStart: number;
  refundPercent: number;
};

/** `(admin)/cancellation-policies` — every policy with its tiers, matching §7.1's matrix shape. */
export async function listCancellationPoliciesWithTiers(
  executor: Executor,
): Promise<(CancellationPolicyOption & { tiers: CancellationPolicyTierRow[] })[]> {
  const [policies, allTiers] = await Promise.all([
    listCancellationPolicies(executor),
    executor
      .select({
        id: cancellationPolicyTier.id,
        policyId: cancellationPolicyTier.policyId,
        minHoursBeforeStart: cancellationPolicyTier.minHoursBeforeStart,
        refundPercent: cancellationPolicyTier.refundPercent,
      })
      .from(cancellationPolicyTier)
      .orderBy(sql`${cancellationPolicyTier.minHoursBeforeStart} DESC`),
  ]);

  const byPolicy = new Map<string, CancellationPolicyTierRow[]>();
  for (const tier of allTiers) {
    const list = byPolicy.get(tier.policyId) ?? [];
    list.push(tier);
    byPolicy.set(tier.policyId, list);
  }

  return policies.map((policy) => ({ ...policy, tiers: byPolicy.get(policy.id) ?? [] }));
}
