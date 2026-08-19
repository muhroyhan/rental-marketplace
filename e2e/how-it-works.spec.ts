import { test, expect, type E2EContext } from "./fixtures";

test.describe.configure({ mode: "serial" });

async function seedCart(e2e: E2EContext, renterId: string, namePrefix: string): Promise<void> {
  const itemId = await e2e.fixtures.createItem({
    name: `${namePrefix} Camera`,
    categoryName: "Arch Page",
    rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
  });
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  await e2e.fixtures.addCartLineForUser({ renterId, itemId, period: { start, end } });
}

test.describe("Guide — /how-it-works architecture page", () => {
  test("GUIDE-013 — the page renders standalone, with no session and the guide switched off", async ({
    page,
  }) => {
    await page.goto("/how-it-works");

    await expect(page.getByRole("heading", { name: "Cara Kerja RentHub", level: 1 })).toBeVisible();
    // The one entry tagged "standout" (the GiST exclusion constraint) headlines the page.
    await expect(page.getByText("Perbaikan terbesar dari manual aslinya")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Checkout & Pembayaran", level: 2 }),
    ).toBeVisible();
  });

  test("GUIDE-014 — every registry entry resolves at its own #id anchor", async ({ page }) => {
    await page.goto("/how-it-works");

    // One id from each section, including the standout entry that skips its normal section.
    // An attribute selector, not a `#id` CSS selector: these ids contain literal dots, which
    // `#id` syntax would otherwise parse as class separators.
    for (const id of [
      "availability.gist-exclusion",
      "cart.promo-snapshot",
      "money.largest-remainder",
      "checkout.serializable-lock-order",
    ]) {
      await expect(page.locator(`[id="${id}"]`), id).toHaveCount(1);
    }
  });

  test("GUIDE-015 — the page never links a card to itself", async ({ page }) => {
    await page.goto("/how-it-works");

    // `GuideEntryDetail`'s "Baca versi lengkap" link only makes sense pointing OFF this page —
    // `showArchLink={false}` here is what this asserts stayed wired.
    await expect(page.getByRole("link", { name: /Baca versi lengkap/ })).toHaveCount(0);
  });

  test("GUIDE-016 — the header's \"Cara kerja\" link works with the guide switched off", async ({ page }) => {
    await page.goto("/?guide=off");
    await page.getByRole("link", { name: "Cara kerja" }).click();
    await expect(page).toHaveURL(/\/how-it-works$/);
    await expect(page.getByRole("heading", { name: "Cara Kerja RentHub", level: 1 })).toBeVisible();
  });

  test("GUIDE-017 — a callout's \"Baca versi lengkap\" link opens the matching anchor in a new tab", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Arch Link Cart");

    await renter.page.goto("/cart?guide=on");
    const callout = renter.page.locator('[data-guide-entry="cart.promo-snapshot"]');
    await callout.getByRole("button", { name: "Lihat detail teknis" }).click();

    const archLink = renter.page.getByRole("link", { name: /Baca versi lengkap/ });
    await expect(archLink).toHaveAttribute("target", "_blank");

    const [archPage] = await Promise.all([
      renter.context.waitForEvent("page"),
      archLink.click(),
    ]);
    await archPage.waitForLoadState();

    expect(archPage.url()).toContain("/how-it-works#cart.promo-snapshot");
    await expect(archPage.locator('[id="cart.promo-snapshot"]')).toBeVisible();
    // Landing here from the cart's callout must not have navigated the cart tab itself away.
    await expect(renter.page.getByRole("heading", { name: "Keranjang", level: 1 })).toBeVisible();
  });
});
