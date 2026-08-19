import type { Page } from "@playwright/test";
import { test, expect, type E2EContext } from "./fixtures";

test.describe.configure({ mode: "serial" });

/** Every mounted guide callout, whatever entry it renders. */
function anchors(page: Page) {
  return page.locator("[data-guide-entry]");
}

function tourLauncher(page: Page) {
  return page.getByRole("button", { name: /^Mulai tur \(\d+ langkah\)$/ });
}

/**
 * The guide starts OFF on the server and on first paint (`use-guide-storage.ts` avoids a
 * hydration mismatch by design), so `?guide=on` only takes effect after an effect runs. A bare
 * `locator.count()` is a single un-retried read and would race that — wait for the launcher,
 * which cannot exist until at least one anchor has registered itself.
 */
async function waitForMountedAnchorCount(page: Page): Promise<number> {
  await expect(tourLauncher(page)).toBeVisible();
  const mounted = await anchors(page).count();
  await expect(tourLauncher(page)).toHaveText(`Mulai tur (${mounted} langkah)`);
  return mounted;
}

async function seedCart(e2e: E2EContext, renterId: string, namePrefix: string): Promise<void> {
  const itemId = await e2e.fixtures.createItem({
    name: `${namePrefix} Camera`,
    categoryName: "Guide Tour",
    rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
  });
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  await e2e.fixtures.addCartLineForUser({ renterId, itemId, period: { start, end } });
}

test.describe("Guide — interactive tour", () => {
  test("GUIDE-003 — the tour's step count matches the anchors actually mounted on the cart", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Tour Cart");

    await renter.page.goto("/cart?guide=on");

    // The launcher reports the same number of steps as there are anchors in the DOM — an
    // orphaned anchor id (one with no registry entry) renders nothing and would desync these.
    const mounted = await waitForMountedAnchorCount(renter.page);
    expect(mounted).toBeGreaterThan(0);
  });

  test("GUIDE-004 — stepping through the checkout tour walks every guard and then closes", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Tour Checkout");

    await renter.page.goto("/checkout?guide=on");
    const mounted = await waitForMountedAnchorCount(renter.page);
    expect(mounted).toBeGreaterThan(1);

    await tourLauncher(renter.page).click();

    const tour = renter.page.getByRole("region", { name: "Tur panduan portofolio" });
    await expect(tour).toBeVisible();
    await expect(tour.getByText(`Langkah 1 dari ${mounted}`)).toBeVisible();
    // Exactly one anchor is highlighted at a time.
    await expect(renter.page.locator("[data-guide-active]")).toHaveCount(1);

    await expect(tour.getByRole("button", { name: "Sebelumnya" })).toBeDisabled();

    for (let step = 2; step <= mounted; step += 1) {
      await tour.getByRole("button", { name: "Berikutnya" }).click();
      await expect(tour.getByText(`Langkah ${step} dari ${mounted}`)).toBeVisible();
      await expect(renter.page.locator("[data-guide-active]")).toHaveCount(1);
    }

    // Last step swaps "Berikutnya" for "Selesai", which ends the tour and clears the highlight.
    await tour.getByRole("button", { name: "Selesai" }).click();
    await expect(tour).toBeHidden();
    await expect(renter.page.locator("[data-guide-active]")).toHaveCount(0);
  });

  test("GUIDE-005 — the technical detail of a tour step quotes real source paths", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Tour Detail");

    await renter.page.goto("/checkout?guide=on");
    await waitForMountedAnchorCount(renter.page);
    await tourLauncher(renter.page).click();

    const tour = renter.page.getByRole("region", { name: "Tur panduan portofolio" });
    await tour.getByRole("button", { name: "Lihat detail teknis" }).click();
    await expect(tour.getByText("src/modules/", { exact: false }).first()).toBeVisible();
  });

  test("GUIDE-006 — no tour launcher appears while the guide is switched off", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Tour Off");

    await renter.page.goto("/cart?guide=off");
    // The promo box proves the cart itself rendered, so a zero anchor count below is the guide
    // genuinely staying out of the DOM rather than an empty page.
    await expect(renter.page.getByRole("heading", { name: "Kode promo" })).toBeVisible();
    await expect(anchors(renter.page)).toHaveCount(0);
    await expect(tourLauncher(renter.page)).toHaveCount(0);
  });
});
