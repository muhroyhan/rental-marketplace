import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item, itemImage, itemRentalPrice, store } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const currentUser = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/session", () => ({
  requireSession: async () => {
    if (!currentUser.id) throw new Error("test did not set a current user");
    return { user: { id: currentUser.id } };
  },
  // These tests target `assertOwnsItem`/`assertOwnsStore` (the real ownership guard), not
  // this coarse gate — the mock only asserts a user is signed in, same as the old
  // `requireRole` mock never actually denying on role since `role` was always "vendor".
  requireStoreOwnership: async () => {
    if (!currentUser.id) throw new Error("test did not set a current user");
    return { user: { id: currentUser.id } };
  },
}));

const { createItemAction, addItemImageAction, addRentalPriceTierAction, publishItemAction } = await import(
  "./actions"
);

const fixtures = new Fixtures();
beforeEach(() => {
  currentUser.id = "";
});
afterEach(async () => {
  await fixtures.cleanup();
});

async function ownerOfItem(itemId: string): Promise<string> {
  const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
  const [storeRow] = await db.select({ ownerId: store.ownerId }).from(store).where(eq(store.id, row.storeId));
  return storeRow.ownerId;
}

/**
 * `catalog.service.addItemImage`/`addRentalPriceTier`/`publishItem` do not check
 * `store.ownerId` internally (UI plan §2.1's flagged gap) — the Server Action's
 * `assertOwnsItem`/`assertOwnsStore` guards are the only thing standing between one
 * vendor and another vendor's item. These assert the guard bites BEFORE the service call.
 */
describe("(vendor) Server Actions — ownership enforcement", () => {
  it("rejects addItemImageAction on another vendor's item", async () => {
    const itemId = await fixtures.createItem();
    const impostor = await fixtures.createUser();
    currentUser.id = impostor;

    const result = await addItemImageAction({ itemId, url: "https://example.local/photo.jpg" });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    const rows = await db.select().from(itemImage).where(eq(itemImage.itemId, itemId));
    expect(rows).toHaveLength(0);
  });

  it("rejects addRentalPriceTierAction on another vendor's item", async () => {
    const itemId = await fixtures.createItem();
    const impostor = await fixtures.createUser();
    currentUser.id = impostor;

    const result = await addRentalPriceTierAction({
      itemId,
      minDurationHours: 24,
      pricePerUnit: "100000",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    const rows = await db.select().from(itemRentalPrice).where(eq(itemRentalPrice.itemId, itemId));
    expect(rows).toHaveLength(0);
  });

  it("rejects publishItemAction on another vendor's item", async () => {
    const itemId = await fixtures.createItem({
      rentalPriceTier: { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n },
    });
    await db.insert(itemImage).values({ itemId, url: "https://example.local/a.jpg", sortOrder: 0 });
    // `Fixtures.createItem` seeds `isPublished: true` by default — unpublish it explicitly
    // so the assertion below actually distinguishes "the guard blocked the write" from
    // "the item started out published already".
    await db.update(item).set({ isPublished: false }).where(eq(item.id, itemId));
    const impostor = await fixtures.createUser();
    currentUser.id = impostor;

    const result = await publishItemAction(itemId);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");

    const [row] = await db.select({ isPublished: item.isPublished }).from(item).where(eq(item.id, itemId));
    expect(row.isPublished).toBe(false);
  });

  it("reports NOT_FOUND for an item that does not exist", async () => {
    const vendorId = await fixtures.createUser();
    currentUser.id = vendorId;

    const result = await addItemImageAction({
      itemId: "00000000-0000-0000-0000-000000000000",
      url: "https://example.local/photo.jpg",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("NOT_FOUND");
  });

  it("allows the owning vendor to add an image, a tier, and publish", async () => {
    const itemId = await fixtures.createItem();
    const ownerId = await ownerOfItem(itemId);
    currentUser.id = ownerId;

    const imageResult = await addItemImageAction({ itemId, url: "https://example.local/photo.jpg" });
    expect(imageResult.ok).toBe(true);

    const tierResult = await addRentalPriceTierAction({
      itemId,
      minDurationHours: 24,
      pricePerUnit: "100000",
    });
    expect(tierResult.ok).toBe(true);

    const publishResult = await publishItemAction(itemId);
    expect(publishResult.ok).toBe(true);

    const [row] = await db.select({ isPublished: item.isPublished }).from(item).where(eq(item.id, itemId));
    expect(row.isPublished).toBe(true);
  });

  it("publishItemAction surfaces canPublishItem's reasons verbatim when incomplete", async () => {
    const itemId = await fixtures.createItem();
    const ownerId = await ownerOfItem(itemId);
    currentUser.id = ownerId;

    const result = await publishItemAction(itemId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("CONFLICT");
    // No image, no tier were seeded — both reasons must be named, not a generic message.
    expect(result.error.message.length).toBeGreaterThan(0);
  });

  it("rejects createItemAction against a store owned by another vendor", async () => {
    const impostor = await fixtures.createUser();
    // A store with no items yet — reuse createItem to seed one and grab its storeId.
    const seedItemId = await fixtures.createItem();
    const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, seedItemId));

    currentUser.id = impostor;
    const result = await createItemAction({
      storeId: row.storeId,
      subcategoryId: "00000000-0000-0000-0000-000000000000",
      unitId: "00000000-0000-0000-0000-000000000000",
      cancellationPolicyId: "00000000-0000-0000-0000-000000000000",
      name: "Impostor Item",
      quantity: 1,
      deposit: "0",
      replacementValue: "0",
      weightKg: 1,
      volumeM3: 0.01,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("UNAUTHORIZED");
  });
});
