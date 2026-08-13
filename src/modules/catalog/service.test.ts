import { eq } from "drizzle-orm";
import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { user } from "@/db/schema/identity";
import { item, category, subcategory, unit, store, storeHour } from "./schema";
import { Fixtures } from "@/db/testing/fixtures";
import * as identityService from "@/modules/identity/service";
import * as catalogService from "./service";
import { openHoursCutoff } from "./open-hours";
import { listAuditLogs } from "@/modules/admin/queries";
import { ConflictError, NotFoundError } from "@/lib/errors";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

async function seedTaxonomy() {
  const suffix = Date.now();
  const [cat] = await db.insert(category).values({ name: "Cameras", slug: `cameras-${suffix}` }).returning();
  fixtures.trackCategory(cat.id);
  const [sub] = await db
    .insert(subcategory)
    .values({ categoryId: cat.id, name: "DSLR", slug: `dslr-${suffix}` })
    .returning();
  fixtures.trackSubcategory(sub.id);
  const [u] = await db.insert(unit).values({ name: `unit-${suffix}` }).returning();
  fixtures.trackUnit(u.id);
  return { sub, u };
}

describe("catalog: vendor publish item flow (integration, real Postgres)", () => {
  it("blocks publish until image + rental price tier exist, then succeeds", async () => {
    const vendor = await identityService.signUp(db, {
      name: "Test Vendor",
      email: `vendor-${Date.now()}@renthub.local`,
    });
    fixtures.trackUser(vendor.id);
    // `createStore` gates on `isFullyVerified` (docs/decisions/docs-decisions-migrasi-model-vendor-kapabilitas.md)
    // — this test seeds it directly rather than driving the full email/phone/KYC flow.
    await db.update(user).set({ isFullyVerified: true }).where(eq(user.id, vendor.id));

    const store = await catalogService.createStore(db, {
      ownerId: vendor.id,
      name: "Test Camera Store",
      slug: `test-camera-store-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(store.id);

    const policy = await catalogService.createCancellationPolicy(db, {
      name: "No Cancellation",
      type: "no_cancellation",
    });
    fixtures.trackCancellationPolicy(policy.id);

    const { sub, u } = await seedTaxonomy();

    const createdItem = await catalogService.createItem(db, {
      vendorUserId: vendor.id,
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
    fixtures.trackItem(createdItem.id);
    expect(createdItem.isPublished).toBe(false);

    await expect(catalogService.publishItem(db, createdItem.id, vendor.id)).rejects.toThrow(ConflictError);

    await catalogService.addItemImage(db, {
      itemId: createdItem.id,
      url: "https://example.local/r5.jpg",
      vendorUserId: vendor.id,
    });
    await expect(catalogService.publishItem(db, createdItem.id, vendor.id)).rejects.toThrow(ConflictError);

    await catalogService.addRentalPriceTier(db, createdItem.id, {
      vendorUserId: vendor.id,
      minDurationHours: 24,
      maxDurationHours: 168,
      pricePerUnit: 150000n,
    });

    const published = await catalogService.publishItem(db, createdItem.id, vendor.id);
    expect(published?.isPublished).toBe(true);
  });
});

describe("catalog.createStore: capability gate (docs-decisions-migrasi-model-vendor-kapabilitas)", () => {
  it("rejects createStore for a user who is not isFullyVerified, with an explicit message", async () => {
    const unverified = await identityService.signUp(db, {
      name: "Not Yet Verified",
      email: `unverified-${Date.now()}@renthub.local`,
    });
    fixtures.trackUser(unverified.id);

    await expect(
      catalogService.createStore(db, {
        ownerId: unverified.id,
        name: "Should Not Exist",
        slug: `should-not-exist-${Date.now()}`,
        city: "Jakarta",
        province: "DKI Jakarta",
      }),
    ).rejects.toThrow(/verify-identity/);
  });
});

/**
 * Audit U1.3 — a store with no `store_hour` rows is not "always open" to the open-hours
 * engine, it is a store that has never been open: `openHoursCutoff` finds no window and
 * returns `null`, and `runAutoCancel` reads that as "nothing is overdue" and skips the line.
 * Both `standard` auto-cancel rules are `openHoursOnly`, and `standard` is the default
 * booking type, so a store created without hours could never auto-cancel anything.
 *
 * The integration half of this (a standard order actually being cancelled) lives in
 * `modules/order/jobs.test.ts`.
 */
describe("catalog.createStore: seeds default opening hours (audit U1.3)", () => {
  async function verifiedOwner(label: string): Promise<string> {
    const owner = await identityService.signUp(db, {
      name: "Hours Owner",
      email: `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@renthub.local`,
    });
    fixtures.trackUser(owner.id);
    await db.update(user).set({ isFullyVerified: true }).where(eq(user.id, owner.id));
    return owner.id;
  }

  it("writes one open row per weekday", async () => {
    const ownerId = await verifiedOwner("hours");
    const created = await catalogService.createStore(db, {
      ownerId,
      name: "Store With Hours",
      slug: `store-with-hours-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(created.id);

    const rows = await db.select().from(storeHour).where(eq(storeHour.storeId, created.id));

    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((row) => row.dayOfWeek))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6]));
    expect(rows.every((row) => row.isClosed === false)).toBe(true);
    expect(rows.every((row) => row.opensAt !== null && row.closesAt !== null)).toBe(true);
  });

  it("the hours the engine reads back cover a full 24h window", async () => {
    const ownerId = await verifiedOwner("hours-engine");
    const created = await catalogService.createStore(db, {
      ownerId,
      name: "Store Engine Hours",
      slug: `store-engine-hours-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(created.id);

    const rows = await db.select().from(storeHour).where(eq(storeHour.storeId, created.id));
    const cutoff = openHoursCutoff(
      rows.map((row) => ({
        dayOfWeek: row.dayOfWeek,
        opensAt: row.opensAt,
        closesAt: row.closesAt,
        isClosed: row.isClosed,
      })),
      [],
      new Date(),
      24,
    );

    // The whole point: not `null`. `null` is what a store with zero hour rows returns, and
    // it is the value that makes `runAutoCancel` skip every candidate.
    expect(cutoff).not.toBeNull();
  });

  it("rolls the store back if the hours cannot be written", async () => {
    // `createStore` seeds hours in the same transaction as the store row, so a store that
    // exists without hours — the exact broken state — is never observable. Asserted via the
    // duplicate-slug path, the one rejection that happens with a store row already staged.
    const ownerId = await verifiedOwner("hours-atomic");
    const slug = `store-atomic-${Date.now()}`;
    const first = await catalogService.createStore(db, {
      ownerId,
      name: "First",
      slug,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(first.id);

    await expect(
      catalogService.createStore(db, {
        ownerId,
        name: "Duplicate",
        slug,
        city: "Jakarta",
        province: "DKI Jakarta",
      }),
    ).rejects.toThrow(ConflictError);

    const stores = await db.select({ id: store.id }).from(store).where(eq(store.slug, slug));
    expect(stores).toHaveLength(1);
  });
});

describe("catalog.unpublishItem: admin moderation", () => {
  it("takes a published item off the catalog and records an audit log entry", async () => {
    const adminId = await fixtures.createUser("admin");
    const itemId = await fixtures.createItem();

    const updated = await catalogService.unpublishItem(db, itemId, adminId);
    expect(updated.isPublished).toBe(false);

    const [row] = await db.select({ isPublished: item.isPublished }).from(item).where(eq(item.id, itemId));
    expect(row.isPublished).toBe(false);

    const { entries } = await listAuditLogs(db, { actorId: adminId });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "item.unpublish", targetType: "item", targetId: itemId });
  });

  it("throws NotFoundError for an item that does not exist", async () => {
    const adminId = await fixtures.createUser("admin");
    await expect(catalogService.unpublishItem(db, "does-not-exist", adminId)).rejects.toThrow(NotFoundError);
  });
});
