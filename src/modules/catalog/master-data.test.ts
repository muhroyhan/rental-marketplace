import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { item } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, NotFoundError } from "@/lib/errors";
import {
  createCategory,
  updateCategory,
  deleteCategory,
  createSubcategory,
  deleteSubcategory,
  createUnit,
  updateUnit,
  deleteUnit,
  createCancellationPolicy,
  updateCancellationPolicy,
  deleteCancellationPolicy,
  createCancellationPolicyTier,
  updateCancellationPolicyTier,
  deleteCancellationPolicyTier,
} from "./service";
import {
  listCategoriesWithSubcategories,
  listCancellationPoliciesWithTiers,
  listUnits,
} from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

function unique(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

describe("category/subcategory master data (sisa Fase 13)", () => {
  it("creates, lists nested, updates and deletes", async () => {
    const cat = await createCategory(db, { name: "Kamera", slug: unique("kamera") });
    fixtures.trackCategory(cat.id);

    const sub = await createSubcategory(db, { categoryId: cat.id, name: "DSLR", slug: unique("dslr") });
    fixtures.trackSubcategory(sub.id);

    const { subcategories } = (await listCategoriesWithSubcategories(db)).find((c) => c.id === cat.id)!;
    expect(subcategories.map((s) => s.name)).toEqual(["DSLR"]);

    const renamed = await updateCategory(db, cat.id, { name: "Kamera & Lensa" });
    expect(renamed.name).toBe("Kamera & Lensa");

    await deleteSubcategory(db, sub.id);
    await deleteCategory(db, cat.id);

    const after = await listCategoriesWithSubcategories(db);
    expect(after.find((c) => c.id === cat.id)).toBeUndefined();
  });

  it("refuses a duplicate slug", async () => {
    const slug = unique("dup");
    const cat = await createCategory(db, { name: "A", slug });
    fixtures.trackCategory(cat.id);

    await expect(createCategory(db, { name: "B", slug })).rejects.toThrow(ConflictError);
  });

  it("refuses to delete a category still referenced by a published item", async () => {
    const itemId = await fixtures.createItem();
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });
    if (!row) throw new Error("item not found");
    const categoryId = (await listCategoriesWithSubcategories(db)).find((c) =>
      c.subcategories.some((s) => s.id === row.subcategoryId),
    )!.id;

    await expect(deleteCategory(db, categoryId)).rejects.toThrow(ConflictError);
  });

  it("update/delete throw NotFoundError for a missing id", async () => {
    await expect(updateCategory(db, "does-not-exist", { name: "x" })).rejects.toThrow(NotFoundError);
    await expect(deleteCategory(db, "does-not-exist")).rejects.toThrow(NotFoundError);
  });
});

describe("unit master data", () => {
  it("creates, lists, updates, deletes", async () => {
    const created = await createUnit(db, { name: unique("unit") });
    fixtures.trackUnit(created.id);

    expect((await listUnits(db)).some((u) => u.id === created.id)).toBe(true);

    const renamed = await updateUnit(db, created.id, { name: unique("renamed") });
    expect(renamed.id).toBe(created.id);

    await deleteUnit(db, created.id);
    expect((await listUnits(db)).some((u) => u.id === created.id)).toBe(false);
  });

  it("refuses to delete a unit still referenced by an item", async () => {
    const itemId = await fixtures.createItem();
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });
    if (!row) throw new Error("item not found");

    await expect(deleteUnit(db, row.unitId)).rejects.toThrow(ConflictError);
  });
});

describe("cancellation policy + tier master data (§7.1's matrix, editable without a deploy)", () => {
  it("creates a policy with tiers and lists them nested, ranked by minHoursBeforeStart", async () => {
    const policy = await createCancellationPolicy(db, { name: unique("Policy"), type: "immediate_7_days" });
    fixtures.trackCancellationPolicy(policy.id);

    const tierLow = await createCancellationPolicyTier(db, {
      policyId: policy.id,
      minHoursBeforeStart: 24,
      refundPercent: 50,
    });
    const tierHigh = await createCancellationPolicyTier(db, {
      policyId: policy.id,
      minHoursBeforeStart: 168,
      refundPercent: 100,
    });

    const found = (await listCancellationPoliciesWithTiers(db)).find((p) => p.id === policy.id)!;
    expect(found.tiers.map((t) => t.id)).toEqual([tierHigh.id, tierLow.id]); // highest threshold first

    await deleteCancellationPolicyTier(db, tierLow.id);
    await deleteCancellationPolicyTier(db, tierHigh.id);
  });

  it("editing a tier's refundPercent changes what the NEXT lookup sees — no redeploy needed", async () => {
    const policy = await createCancellationPolicy(db, { name: unique("Policy"), type: "last_minute" });
    fixtures.trackCancellationPolicy(policy.id);
    const tier = await createCancellationPolicyTier(db, {
      policyId: policy.id,
      minHoursBeforeStart: 0,
      refundPercent: 100,
    });

    const updated = await updateCancellationPolicyTier(db, tier.id, { refundPercent: 25 });
    expect(updated.refundPercent).toBe(25);

    const found = (await listCancellationPoliciesWithTiers(db)).find((p) => p.id === policy.id)!;
    expect(found.tiers[0].refundPercent).toBe(25);

    await deleteCancellationPolicyTier(db, tier.id);
  });

  it("refuses to delete a policy still referenced by an item", async () => {
    const itemId = await fixtures.createItem();
    const row = await db.query.item.findFirst({ where: eq(item.id, itemId) });
    if (!row) throw new Error("item not found");

    await expect(deleteCancellationPolicy(db, row.cancellationPolicyId)).rejects.toThrow(ConflictError);
  });

  it("update throws NotFoundError for a missing id", async () => {
    await expect(updateCancellationPolicy(db, "does-not-exist", { name: "x" })).rejects.toThrow(
      NotFoundError,
    );
  });
});

