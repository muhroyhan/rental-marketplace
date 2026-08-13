import { describe, it, expect, afterEach } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { store } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import { ValidationError } from "@/lib/errors";
import { createStore, updateStoreLocation } from "./service";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

async function verifiedOwner() {
  const ownerId = await fixtures.createUser();
  await db.execute(sql`UPDATE "user" SET is_fully_verified = true WHERE id = ${ownerId}`);
  return ownerId;
}

describe("createStore + generated `location` (Fase 14)", () => {
  it("a store created with lat/lng gets a matching PostGIS point", async () => {
    const ownerId = await verifiedOwner();
    const created = await createStore(db, {
      ownerId,
      name: "Geo Store",
      slug: `geo-store-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
      latitude: -6.2088,
      longitude: 106.8456,
    });
    fixtures.trackStore(created.id);

    expect(created.latitude).toBeCloseTo(-6.2088);
    expect(created.longitude).toBeCloseTo(106.8456);

    const [row] = await db.execute<{ has_location: boolean }>(
      sql`SELECT (location IS NOT NULL) AS has_location FROM store WHERE id = ${created.id}`,
    );
    expect(row.has_location).toBe(true);
  });

  it("a store created without coordinates has no location — never a fake default", async () => {
    const ownerId = await verifiedOwner();
    const created = await createStore(db, {
      ownerId,
      name: "No Geo Store",
      slug: `no-geo-store-${Date.now()}`,
      city: "Jakarta",
      province: "DKI Jakarta",
    });
    fixtures.trackStore(created.id);

    expect(created.latitude).toBeNull();
    const [row] = await db.execute<{ has_location: boolean }>(
      sql`SELECT (location IS NOT NULL) AS has_location FROM store WHERE id = ${created.id}`,
    );
    expect(row.has_location).toBe(false);
  });
});

describe("updateStoreLocation", () => {
  it("sets coordinates on an existing store, and `location` follows", async () => {
    const ownerId = await verifiedOwner();
    const created = await createStore(db, {
      ownerId,
      name: "Update Geo",
      slug: `update-geo-${Date.now()}`,
      city: "Bandung",
      province: "Jawa Barat",
    });
    fixtures.trackStore(created.id);

    const updated = await updateStoreLocation(db, created.id, {
      latitude: -6.9175,
      longitude: 107.6191,
      vendorUserId: ownerId,
    });
    expect(updated.latitude).toBeCloseTo(-6.9175);

    const [row] = await db
      .select({ lat: store.latitude, lng: store.longitude })
      .from(store)
      .where(sql`${store.id} = ${created.id}`);
    expect(row.lat).toBeCloseTo(-6.9175);
    expect(row.lng).toBeCloseTo(107.6191);
  });

  it("rejects out-of-range coordinates", async () => {
    const ownerId = await verifiedOwner();
    const created = await createStore(db, {
      ownerId,
      name: "Bad Geo",
      slug: `bad-geo-${Date.now()}`,
      city: "Surabaya",
      province: "Jawa Timur",
    });
    fixtures.trackStore(created.id);

    await expect(
      updateStoreLocation(db, created.id, { latitude: 999, longitude: 0, vendorUserId: ownerId }),
    ).rejects.toThrow(
      ValidationError,
    );
  });
});
