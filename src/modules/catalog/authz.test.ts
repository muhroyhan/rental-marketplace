import { describe, it, expect, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { item, itemImage, itemRentalPrice, store } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import { UnauthorizedError } from "@/lib/errors";
import * as catalogService from "./service";

/**
 * Review R2.1 — every catalog write proves the caller owns the store, in the SERVICE.
 *
 * Until now the only guard was `assertOwnsStore`/`assertOwnsItem` in
 * `app/(vendor)/actions.ts`; none of these functions even received an owner identity, so a
 * caller that skipped the action — a job, a test, or `/api/v1` — wrote to any vendor's
 * catalogue. Each test below is the cross-vendor attempt, run directly against the service.
 */
const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

async function verifiedUser(): Promise<string> {
  const id = await fixtures.createUser();
  await db.execute(sql`UPDATE "user" SET is_fully_verified = true WHERE id = ${id}`);
  return id;
}

/** A store owned by `ownerId`, plus one item in it and the taxonomy that item needs. */
async function seedVendorWithItem() {
  const ownerId = await verifiedUser();
  const created = await catalogService.createStore(db, {
    ownerId,
    name: "Authz Store",
    slug: `authz-store-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    city: "Jakarta",
    province: "DKI Jakarta",
  });
  fixtures.trackStore(created.id);

  const itemId = await fixtures.createItemInStore(created.id);
  return { ownerId, storeId: created.id, itemId };
}

describe("catalog writes reject a vendor who does not own the target (R2.1)", () => {
  it("createItem refuses a store belonging to someone else", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();
    const [existing] = await db.select().from(item).where(eq(item.id, victim.itemId));

    await expect(
      catalogService.createItem(db, {
        vendorUserId: attacker,
        storeId: victim.storeId,
        subcategoryId: existing.subcategoryId,
        unitId: existing.unitId,
        cancellationPolicyId: existing.cancellationPolicyId,
        name: "Barang Selundupan",
        slug: `selundupan-${Date.now()}`,
        quantity: 1,
        deposit: 0n,
        replacementValue: 0n,
      }),
    ).rejects.toThrow(UnauthorizedError);

    // And nothing was written.
    const rows = await db.select().from(item).where(eq(item.storeId, victim.storeId));
    expect(rows).toHaveLength(1);
  });

  it("createItem still works for the real owner", async () => {
    const victim = await seedVendorWithItem();
    const [existing] = await db.select().from(item).where(eq(item.id, victim.itemId));

    const created = await catalogService.createItem(db, {
      vendorUserId: victim.ownerId,
      storeId: victim.storeId,
      subcategoryId: existing.subcategoryId,
      unitId: existing.unitId,
      cancellationPolicyId: existing.cancellationPolicyId,
      name: "Barang Sah",
      slug: `sah-${Date.now()}`,
      quantity: 1,
      deposit: 0n,
      replacementValue: 0n,
    });
    fixtures.trackItem(created.id);
    expect(created.storeId).toBe(victim.storeId);
  });

  it("addItemImage refuses another vendor's item", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();

    await expect(
      catalogService.addItemImage(db, {
        itemId: victim.itemId,
        url: "https://example.local/defaced.jpg",
        vendorUserId: attacker,
      }),
    ).rejects.toThrow(UnauthorizedError);

    const images = await db.select().from(itemImage).where(eq(itemImage.itemId, victim.itemId));
    expect(images).toHaveLength(0);
  });

  it("addRentalPriceTier refuses another vendor's item", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();

    await expect(
      catalogService.addRentalPriceTier(db, victim.itemId, {
        vendorUserId: attacker,
        minDurationHours: 24,
        pricePerUnit: 1n,
      }),
    ).rejects.toThrow(UnauthorizedError);

    const tiers = await db
      .select()
      .from(itemRentalPrice)
      .where(eq(itemRentalPrice.itemId, victim.itemId));
    expect(tiers).toHaveLength(0);
  });

  it("publishItem refuses another vendor's item", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();

    await expect(catalogService.publishItem(db, victim.itemId, attacker)).rejects.toThrow(
      UnauthorizedError,
    );
  });

  it("updateStoreLocation refuses another vendor's store", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();

    await expect(
      catalogService.updateStoreLocation(db, victim.storeId, {
        latitude: -6.2,
        longitude: 106.8,
        vendorUserId: attacker,
      }),
    ).rejects.toThrow(UnauthorizedError);

    const [row] = await db.select({ lat: store.latitude }).from(store).where(eq(store.id, victim.storeId));
    expect(row.lat).toBeNull();
  });

  it("ownership is checked BEFORE validation — an attacker learns nothing from the error", async () => {
    const victim = await seedVendorWithItem();
    const attacker = await verifiedUser();

    // Coordinates are also invalid; the authorization failure must be what surfaces, so a
    // probe cannot use error type to discover which stores exist.
    await expect(
      catalogService.updateStoreLocation(db, victim.storeId, {
        latitude: 999,
        longitude: 999,
        vendorUserId: attacker,
      }),
    ).rejects.toThrow(UnauthorizedError);
  });
});
