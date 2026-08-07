import { eq, count } from "drizzle-orm";
import type { db as Db } from "@/db/client";
import { NotFoundError, ConflictError } from "@/lib/errors";
import { store, item, itemImage, itemRentalPrice, cancellationPolicy } from "./schema";
import { canPublishItem } from "./policy";

type Database = typeof Db;

export async function createStore(
  db: Database,
  input: { ownerId: string; name: string; slug: string; city: string; province: string },
) {
  const existing = await db.query.store.findFirst({ where: eq(store.slug, input.slug) });
  if (existing) throw new ConflictError(`Store slug already taken: ${input.slug}`);

  const [created] = await db.insert(store).values(input).returning();
  return created;
}

/** Item wizard step 1: base info + policy + unit. Item starts unpublished. */
export async function createItem(
  db: Database,
  input: {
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
  },
) {
  const [created] = await db.insert(item).values(input).returning();
  return created;
}

/** Item wizard step 2: images. */
export async function addItemImage(db: Database, itemId: string, url: string, sortOrder = 0) {
  const [row] = await db.insert(itemImage).values({ itemId, url, sortOrder }).returning();
  return row;
}

/** Item wizard step 3: tiered rental price — flat per-unit price for a duration range (plan §6). */
export async function addRentalPriceTier(
  db: Database,
  itemId: string,
  input: { minDurationHours: number; maxDurationHours?: number; pricePerUnit: bigint },
) {
  const [row] = await db.insert(itemRentalPrice).values({ itemId, ...input }).returning();
  return row;
}

/** Item wizard step 4: publish, gated by canPublishItem. */
export async function publishItem(db: Database, itemId: string) {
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
    throw new ConflictError(`Cannot publish item: ${guard.reasons.join(", ")}`);
  }

  const [updated] = await db.update(item).set({ isPublished: true, updatedAt: new Date() }).where(eq(item.id, itemId)).returning();
  return updated;
}

export async function createCancellationPolicy(
  db: Database,
  input: { name: string; type: "no_cancellation" | "immediate_14_days" | "immediate_7_days" | "last_minute" },
) {
  const [row] = await db.insert(cancellationPolicy).values(input).returning();
  return row;
}
