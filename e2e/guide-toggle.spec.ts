import { test, expect } from "./fixtures";

test.describe.configure({ mode: "serial" });

/**
 * Portfolio Interactive Guide — G1 foundation smoke coverage. Not a vitest unit test: the
 * project has no jsdom/Testing Library, and the behaviour that matters here (does the toggle
 * actually persist across a real reload, does the callout markup actually leave the DOM) only
 * means something against a real browser + real localStorage, which is exactly what the
 * existing Playwright + persona infrastructure already provides.
 */
test.describe("Guide — toggle + callout", () => {
  test("GUIDE-001 — toggle defaults off, persists on, and disappears again when off", async ({ page }) => {
    await page.goto("/");
    const toggle = page.getByRole("switch", { name: "Panduan Portofolio" });
    await expect(toggle).toBeVisible();
    await expect(toggle).not.toBeChecked();

    await toggle.click();
    await expect(toggle).toBeChecked();

    await page.reload();
    await expect(page.getByRole("switch", { name: "Panduan Portofolio" })).toBeChecked();

    await page.getByRole("switch", { name: "Panduan Portofolio" }).click();
    await page.reload();
    await expect(page.getByRole("switch", { name: "Panduan Portofolio" })).not.toBeChecked();
  });

  test("GUIDE-002 — the cart's promo callout only renders in the DOM once the guide is turned on", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const itemId = await e2e.fixtures.createItem({
      name: "Guide Toggle Tripod",
      categoryName: "Design Review",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 75_000n },
    });
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    await e2e.fixtures.addSelfPickupCartLineForUser({
      renterId: renter.userId,
      itemId,
      period: { start, end },
    });

    await renter.page.goto("/cart?guide=off");
    await expect(renter.page.getByRole("heading", { name: "Kode promo" })).toBeVisible();
    await expect(renter.page.getByText("Kalau promo yang kamu pakai jadi tidak berlaku")).toHaveCount(0);

    await renter.page.goto("/cart?guide=on");
    await expect(
      renter.page.getByText("Kalau promo yang kamu pakai jadi tidak berlaku"),
    ).toBeVisible();
  });
});
