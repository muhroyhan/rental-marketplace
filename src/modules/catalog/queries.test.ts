import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, store, subcategory } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import * as catalogService from "./service";
import * as catalogQueries from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

/** Fixture items belong to a generated store; R2.1 makes writes require that store's owner. */
async function ownerOfItem(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

describe("catalog queries — public visibility (integration, real Postgres) — UI plan §10", () => {
  it("listItems only returns published items from active stores", async () => {
    const published = await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 1, maxDurationHours: 24, pricePerUnit: 15_000n },
    });

    const draft = await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 1, maxDurationHours: 24, pricePerUnit: 15_000n },
    });
    await db.update(item).set({ isPublished: false }).where(eq(item.id, draft));

    const inactiveStoreOwner = await fixtures.createUser();
    const inactiveStoreItem = await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 1, maxDurationHours: 24, pricePerUnit: 15_000n },
    });
    const inactiveItemRow = await db.query.item.findFirst({ where: eq(item.id, inactiveStoreItem) });
    await db.update(store).set({ isActive: false }).where(eq(store.id, inactiveItemRow!.storeId));
    void inactiveStoreOwner;

    const { items } = await catalogQueries.listItems(db, { limit: 50 });
    const ids = items.map((row) => row.id);

    expect(ids).toContain(published);
    expect(ids).not.toContain(draft);
    expect(ids).not.toContain(inactiveStoreItem);
  });

  it("getItemBySlug returns null for a draft item — a renter must never view it directly", async () => {
    const itemId = await fixtures.createItem();
    await db.update(item).set({ isPublished: false }).where(eq(item.id, itemId));
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });

    const result = await catalogQueries.getItemBySlug(db, row!.slug);
    expect(result).toBeNull();
  });

  it("getItemBySlug returns full detail (images, tiers) for a published item", async () => {
    const itemId = await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 1, maxDurationHours: 24, pricePerUnit: 20_000n },
    });
    await catalogService.addItemImage(db, {
      itemId,
      url: "https://example.local/photo.jpg",
      vendorUserId: await ownerOfItem(itemId),
      sortOrder: 0,
    });
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });

    const detail = await catalogQueries.getItemBySlug(db, row!.slug);
    expect(detail?.id).toBe(itemId);
    expect(detail?.images).toEqual([{ url: "https://example.local/photo.jpg", sortOrder: 0 }]);
    expect(detail?.rentalPriceTiers).toHaveLength(1);
    expect(detail?.rentalPriceTiers[0].pricePerUnit).toBe(20_000n);
  });

  it("getStoreBySlug returns null for an inactive store, detail for an active one", async () => {
    const itemId = await fixtures.createItem();
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });
    const storeRow = await db.query.store.findFirst({ where: eq(store.id, row!.storeId) });

    const active = await catalogQueries.getStoreBySlug(db, storeRow!.slug);
    expect(active?.id).toBe(storeRow!.id);

    await db.update(store).set({ isActive: false }).where(eq(store.id, storeRow!.id));
    const inactive = await catalogQueries.getStoreBySlug(db, storeRow!.slug);
    expect(inactive).toBeNull();
  });

  it("listCategories/listSubcategories list what was created", async () => {
    const itemId = await fixtures.createItem();
    const itemRow = await db.query.item.findFirst({ where: eq(item.id, itemId) });
    const subcategoryRow = await db.query.subcategory.findFirst({
      where: eq(subcategory.id, itemRow!.subcategoryId),
    });

    const categories = await catalogQueries.listCategories(db);
    const subcategories = await catalogQueries.listSubcategories(db, subcategoryRow!.categoryId);

    expect(subcategories.map((s) => s.id)).toContain(itemRow!.subcategoryId);
    expect(categories.map((c) => c.id)).toContain(subcategoryRow!.categoryId);
  });
});
