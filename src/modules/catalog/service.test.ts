import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { category, subcategory, unit } from "./schema";
import * as identityService from "@/modules/identity/service";
import * as catalogService from "./service";
import { ConflictError } from "@/lib/errors";

async function seedTaxonomy() {
  const suffix = Date.now();
  const [cat] = await db.insert(category).values({ name: "Cameras", slug: `cameras-${suffix}` }).returning();
  const [sub] = await db
    .insert(subcategory)
    .values({ categoryId: cat.id, name: "DSLR", slug: `dslr-${suffix}` })
    .returning();
  const [u] = await db.insert(unit).values({ name: `unit-${suffix}` }).returning();
  return { sub, u };
}

describe("catalog: vendor publish item flow (integration, real Postgres)", () => {
  it("blocks publish until image + rental price tier exist, then succeeds", async () => {
    const vendor = await identityService.signUp(db, {
      name: "Test Vendor",
      email: `vendor-${Date.now()}@renthub.local`,
      role: "vendor",
    });

    const store = await catalogService.createStore(db, {
      ownerId: vendor.id,
      name: "Test Camera Store",
      slug: `test-camera-store-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });

    const policy = await catalogService.createCancellationPolicy(db, {
      name: "No Cancellation",
      type: "no_cancellation",
    });

    const { sub, u } = await seedTaxonomy();

    const createdItem = await catalogService.createItem(db, {
      storeId: store.id,
      subcategoryId: sub.id,
      unitId: u.id,
      cancellationPolicyId: policy.id,
      name: "Canon EOS R5",
      slug: `canon-eos-r5-${Date.now()}`,
      quantity: 2,
      deposit: 500000n,
      replacementValue: 50000000n,
    });
    expect(createdItem.isPublished).toBe(false);

    await expect(catalogService.publishItem(db, createdItem.id)).rejects.toThrow(ConflictError);

    await catalogService.addItemImage(db, createdItem.id, "https://example.local/r5.jpg");
    await expect(catalogService.publishItem(db, createdItem.id)).rejects.toThrow(ConflictError);

    await catalogService.addRentalPriceTier(db, createdItem.id, {
      minDurationHours: 24,
      maxDurationHours: 168,
      pricePerUnit: 150000n,
    });

    const published = await catalogService.publishItem(db, createdItem.id);
    expect(published?.isPublished).toBe(true);
  });
});
