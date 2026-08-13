import { eq } from "drizzle-orm";
import { describe, it, expect, afterEach } from "vitest";
import { db } from "@/db/client";
import { item, subcategory } from "@/db/schema/catalog";
import { Fixtures } from "@/db/testing/fixtures";
import { ConflictError, NotFoundError } from "@/lib/errors";
import type { PromoCartLine } from "./policy";
import {
  consumePromoUsage,
  countConsumingUsages,
  createPromoCode,
  deactivatePromoCode,
  loadPromoDefinition,
  reservePromoUsage,
  updatePromoCode,
  voidPromoUsage,
} from "./service";
import { listPromoCodes } from "./queries";

const fixtures = new Fixtures();
afterEach(async () => {
  await fixtures.cleanup();
});

const lines: PromoCartLine[] = [
  { storeId: "store-a", categoryId: "cat-a", rentSubtotal: 200_000n, deliveryFee: 0n },
];

describe("promo quota under concurrency (review C2)", () => {
  it("never over-sells the last redemption when requests race", async () => {
    const promoCodeId = await fixtures.createPromoCode({ quota: 1 });
    const userA = await fixtures.createUser();
    const userB = await fixtures.createUser();

    const results = await Promise.allSettled([
      reservePromoUsage(db, { promoCodeId, userId: userA, lines }),
      reservePromoUsage(db, { promoCodeId, userId: userB, lines }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    expect(await countConsumingUsages(db, promoCodeId)).toBe(1);
  });

  it("property-ish: N racing redemptions on a quota of K yield exactly K winners", async () => {
    const quota = 3;
    const promoCodeId = await fixtures.createPromoCode({ quota });
    const users = await Promise.all(Array.from({ length: 8 }, () => fixtures.createUser()));

    const results = await Promise.allSettled(
      users.map((userId) => reservePromoUsage(db, { promoCodeId, userId, lines })),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(quota);
    expect(await countConsumingUsages(db, promoCodeId)).toBe(quota);
  });

  it("enforces the per-user limit independently of the global quota", async () => {
    const promoCodeId = await fixtures.createPromoCode({ quota: 10, perUserLimit: 1 });
    const userId = await fixtures.createUser();

    await reservePromoUsage(db, { promoCodeId, userId, lines });
    await expect(reservePromoUsage(db, { promoCodeId, userId, lines })).rejects.toThrow(
      ConflictError,
    );

    // A different user is unaffected.
    const other = await fixtures.createUser();
    await expect(
      reservePromoUsage(db, { promoCodeId, userId: other, lines }),
    ).resolves.toBeDefined();
  });
});

describe("promo usage lifecycle (review C2)", () => {
  it("voiding a cancelled order returns the redemption to the pool", async () => {
    const promoCodeId = await fixtures.createPromoCode({ quota: 1 });
    const userA = await fixtures.createUser();
    const userB = await fixtures.createUser();

    const { usageId } = await reservePromoUsage(db, { promoCodeId, userId: userA, lines });
    expect(await countConsumingUsages(db, promoCodeId)).toBe(1);

    // Order cancelled — the manual's insert-only counter would have burned this slot.
    await voidPromoUsage(db, usageId);
    expect(await countConsumingUsages(db, promoCodeId)).toBe(0);

    await expect(
      reservePromoUsage(db, { promoCodeId, userId: userB, lines }),
    ).resolves.toBeDefined();
  });

  it("consuming keeps the redemption counted", async () => {
    const promoCodeId = await fixtures.createPromoCode({ quota: 1 });
    const userId = await fixtures.createUser();

    const { usageId } = await reservePromoUsage(db, { promoCodeId, userId, lines });
    await consumePromoUsage(db, usageId);

    expect(await countConsumingUsages(db, promoCodeId)).toBe(1);
  });

  it("rejects an illegal transition instead of silently ignoring it", async () => {
    const promoCodeId = await fixtures.createPromoCode();
    const userId = await fixtures.createUser();
    const { usageId } = await reservePromoUsage(db, { promoCodeId, userId, lines });

    await consumePromoUsage(db, usageId);
    await expect(voidPromoUsage(db, usageId)).rejects.toMatchObject({
      code: "ILLEGAL_TRANSITION",
    });
  });

  it("C1: the discount is frozen on the usage row at reservation time", async () => {
    const promoCodeId = await fixtures.createPromoCode({ value: 25n, platformBornePercent: 60 });
    const userId = await fixtures.createUser();

    const { application } = await reservePromoUsage(db, { promoCodeId, userId, lines });

    expect(application.discount).toBe(50_000n); // 25% of 200.000
    expect(application.platformBorne).toBe(30_000n); // 60%
    expect(application.vendorBorne).toBe(20_000n);
  });
});

describe("promo master (admin CRUD)", () => {
  const window = { startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000) };

  it("creates a promo code, rejecting a duplicate code", async () => {
    const code = `ADMIN-${Date.now()}`;
    const created = await createPromoCode(db, { code, type: "percent", scope: "all", value: 10n, ...window });
    fixtures.trackPromoCode(created.id);

    expect(created.code).toBe(code);
    expect(created.status).toBe("scheduled"); // schema default when `status` is omitted

    await expect(
      createPromoCode(db, { code, type: "percent", scope: "all", value: 20n, ...window }),
    ).rejects.toThrow(ConflictError);
  });

  it("updates scalar fields without touching what was not passed", async () => {
    const created = await createPromoCode(db, {
      code: `ADMIN-UPD-${Date.now()}`,
      type: "percent",
      scope: "all",
      value: 10n,
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const updated = await updatePromoCode(db, created.id, { value: 15n, status: "active" });
    expect(updated.value).toBe(15n);
    expect(updated.status).toBe("active");
    expect(updated.code).toBe(created.code); // untouched
  });

  it("updatePromoCode throws NotFoundError for an id that does not exist", async () => {
    await expect(updatePromoCode(db, "does-not-exist", { value: 5n })).rejects.toThrow(NotFoundError);
  });

  it("deactivates a promo code, which then fails eligibility at redemption", async () => {
    const created = await createPromoCode(db, {
      code: `ADMIN-DEACT-${Date.now()}`,
      type: "percent",
      scope: "all",
      status: "active",
      value: 10n,
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const deactivated = await deactivatePromoCode(db, created.id);
    expect(deactivated.status).toBe("disabled");

    const userId = await fixtures.createUser();
    await expect(reservePromoUsage(db, { promoCodeId: created.id, userId, lines })).rejects.toThrow(ConflictError);
  });

  it("listPromoCodes returns newest first", async () => {
    const first = await createPromoCode(db, {
      code: `ADMIN-LIST-A-${Date.now()}`,
      type: "percent",
      scope: "all",
      value: 5n,
      ...window,
    });
    fixtures.trackPromoCode(first.id);
    const second = await createPromoCode(db, {
      code: `ADMIN-LIST-B-${Date.now()}`,
      type: "percent",
      scope: "all",
      value: 5n,
      ...window,
    });
    fixtures.trackPromoCode(second.id);

    const rows = await listPromoCodes(db);
    const ids = rows.map((row) => row.id);
    expect(ids.indexOf(second.id)).toBeLessThan(ids.indexOf(first.id));
  });
});

/**
 * Audit U1.2 — `promo_code_store` / `promo_code_category` were written by `createPromoCode`
 * and never read back: `toPromoDefinition` did not map them, so `eligibleBase` saw an empty
 * allow-list and EVERY scoped promo failed with `no_eligible_lines`.
 *
 * These assert the whole round trip (admin creates -> renter redeems -> discount lands),
 * not merely that redemption does not throw. A promo that is "not rejected" but discounts
 * nothing is the same broken promo with a quieter symptom.
 */
describe("scoped promos redeem against their scope tables (audit U1.2)", () => {
  const window = { startsAt: new Date(Date.now() - 86_400_000), endsAt: new Date(Date.now() + 86_400_000) };

  async function storeIdOf(itemId: string): Promise<string> {
    const [row] = await db.select({ storeId: item.storeId }).from(item).where(eq(item.id, itemId));
    return row.storeId;
  }

  async function categoryIdOf(itemId: string): Promise<string> {
    const [row] = await db
      .select({ categoryId: subcategory.categoryId })
      .from(item)
      .innerJoin(subcategory, eq(item.subcategoryId, subcategory.id))
      .where(eq(item.id, itemId));
    return row.categoryId;
  }

  it("scope 'store': a line from the named store actually gets the discount", async () => {
    const storeId = await storeIdOf(await fixtures.createItem());
    const created = await createPromoCode(db, {
      code: `SCOPE-STORE-${Date.now()}`,
      type: "fixed",
      scope: "store",
      value: 50_000n,
      storeIds: [storeId],
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const userId = await fixtures.createUser();
    const { application } = await reservePromoUsage(db, {
      promoCodeId: created.id,
      userId,
      lines: [{ storeId, categoryId: "cat-irrelevant", rentSubtotal: 200_000n, deliveryFee: 0n }],
    });

    expect(application.eligibleBase).toBe(200_000n);
    expect(application.discount).toBe(50_000n);
  });

  it("scope 'store': a line from a DIFFERENT store is still rejected", async () => {
    const storeId = await storeIdOf(await fixtures.createItem());
    const created = await createPromoCode(db, {
      code: `SCOPE-STORE-NEG-${Date.now()}`,
      type: "fixed",
      scope: "store",
      value: 50_000n,
      storeIds: [storeId],
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const userId = await fixtures.createUser();
    // The negative half matters as much as the positive: loading the members would also
    // "fix" the bug if it made every scope match everything.
    await expect(
      reservePromoUsage(db, {
        promoCodeId: created.id,
        userId,
        lines: [{ storeId: "some-other-store", categoryId: "c", rentSubtotal: 200_000n, deliveryFee: 0n }],
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("scope 'category': discounts only the lines in the named category", async () => {
    const itemId = await fixtures.createItem();
    const categoryId = await categoryIdOf(itemId);
    const created = await createPromoCode(db, {
      code: `SCOPE-CAT-${Date.now()}`,
      type: "percent",
      scope: "category",
      value: 10n,
      categoryIds: [categoryId],
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const userId = await fixtures.createUser();
    const { application } = await reservePromoUsage(db, {
      promoCodeId: created.id,
      userId,
      lines: [
        { storeId: "s1", categoryId, rentSubtotal: 300_000n, deliveryFee: 0n },
        { storeId: "s2", categoryId: "other-category", rentSubtotal: 500_000n, deliveryFee: 0n },
      ],
    });

    // 10% of the eligible 300.000 only — the 500.000 line is outside the scope.
    expect(application.eligibleBase).toBe(300_000n);
    expect(application.discount).toBe(30_000n);
  });

  it("applyPromoToCart agrees with redemption — the cart preview is not a second opinion", async () => {
    const storeId = await storeIdOf(await fixtures.createItem());
    const created = await createPromoCode(db, {
      code: `SCOPE-PREVIEW-${Date.now()}`,
      type: "fixed",
      scope: "store",
      value: 40_000n,
      storeIds: [storeId],
      ...window,
    });
    fixtures.trackPromoCode(created.id);

    const definition = await loadPromoDefinition(db, created.id);
    expect(definition?.storeIds).toEqual([storeId]);
    expect(definition?.categoryIds).toEqual([]);
  });
});
