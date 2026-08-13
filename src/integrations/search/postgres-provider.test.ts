import { describe, it, expect, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { item } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import { createStore } from "@/modules/catalog/service";
import { PostgresSearchProvider } from "./postgres-provider";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

async function verifiedOwner() {
  const ownerId = await fixtures.createUser();
  await db.execute(sql`UPDATE "user" SET is_fully_verified = true WHERE id = ${ownerId}`);
  return ownerId;
}

async function renameItem(itemId: string, fields: { name?: string; description?: string | null }) {
  await db.update(item).set(fields).where(eq(item.id, itemId));
}

const provider = new PostgresSearchProvider();

describe("PostgresSearchProvider — ranking", () => {
  it("ranks a name match above a match that only lands in the description", async () => {
    const nameHit = await fixtures.createItem();
    await renameItem(nameHit, { name: "Kamera Sony Mirrorless", description: "Alat foto profesional" });

    const descriptionOnlyHit = await fixtures.createItem();
    await renameItem(descriptionOnlyHit, {
      name: "Tripod Standar",
      description: "Cocok dipakai bersama kamera sony untuk hasil foto stabil",
    });

    const result = await provider.search(db, { q: "kamera sony" });

    const ids = result.items.map((row) => row.id);
    expect(ids).toContain(nameHit);
    expect(ids).toContain(descriptionOnlyHit);
    expect(ids.indexOf(nameHit)).toBeLessThan(ids.indexOf(descriptionOnlyHit));
  });

  it("finds a name despite a typo, via the pg_trgm fallback", async () => {
    const itemId = await fixtures.createItem();
    await renameItem(itemId, { name: "Mirrorless", description: null });

    const result = await provider.search(db, { q: "mirorles" });

    expect(result.items.map((row) => row.id)).toContain(itemId);
  });

  it("never returns an unpublished item even when the text matches", async () => {
    const itemId = await fixtures.createItem();
    await renameItem(itemId, { name: "Bor Listrik Unik Sekali", description: null });
    await db.update(item).set({ isPublished: false }).where(eq(item.id, itemId));

    const result = await provider.search(db, { q: "bor listrik unik sekali" });

    expect(result.items.map((row) => row.id)).not.toContain(itemId);
  });

  it("falls back to newest-first when no query text is given", async () => {
    const itemId = await fixtures.createItem();
    const result = await provider.search(db, {});
    expect(result.items.map((row) => row.id)).toContain(itemId);
  });
});

describe("PostgresSearchProvider — radius filter (PostGIS)", () => {
  it("includes an item whose store falls within the given radius", async () => {
    const ownerId = await verifiedOwner();
    const jakartaStore = await createStore(db, {
      ownerId,
      name: "Toko Jakarta",
      slug: `search-radius-in-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
      // Monas
      latitude: -6.1754,
      longitude: 106.8272,
    });
    fixtures.trackStore(jakartaStore.id);
    const itemId = await fixtures.createItemInStore(jakartaStore.id);

    // A point a few km away, well inside a 20km radius.
    const result = await provider.search(db, { near: { lat: -6.2088, lng: 106.8456, radiusKm: 20 } });

    expect(result.items.map((row) => row.id)).toContain(itemId);
    const found = result.items.find((row) => row.id === itemId)!;
    expect(found.distanceKm).toBeLessThan(20);
  });

  it("excludes an item whose store falls outside the given radius", async () => {
    const ownerId = await verifiedOwner();
    // Bandung — roughly 120km from central Jakarta, well outside a 20km radius.
    const bandungStore = await createStore(db, {
      ownerId,
      name: "Toko Bandung",
      slug: `search-radius-out-${Date.now()}`,
      city: "Bandung",
      province: "Jawa Barat",
      latitude: -6.9175,
      longitude: 107.6191,
    });
    fixtures.trackStore(bandungStore.id);
    const itemId = await fixtures.createItemInStore(bandungStore.id);

    const result = await provider.search(db, { near: { lat: -6.2088, lng: 106.8456, radiusKm: 20 } });

    expect(result.items.map((row) => row.id)).not.toContain(itemId);
  });

  it("excludes a store with no pinpoint set — never treated as distance zero", async () => {
    const ownerId = await verifiedOwner();
    const noGeoStore = await createStore(db, {
      ownerId,
      name: "Toko Tanpa Pin",
      slug: `search-radius-nogeo-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(noGeoStore.id);
    const itemId = await fixtures.createItemInStore(noGeoStore.id);

    const result = await provider.search(db, { near: { lat: -6.2088, lng: 106.8456, radiusKm: 20 } });

    expect(result.items.map((row) => row.id)).not.toContain(itemId);
  });
});
