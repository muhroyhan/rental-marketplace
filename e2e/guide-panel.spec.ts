import type { Page } from "@playwright/test";
import { test, expect, type E2EContext } from "./fixtures";

test.describe.configure({ mode: "serial" });

function anchors(page: Page) {
  return page.locator("[data-guide-entry]");
}

function tourLauncher(page: Page) {
  return page.getByRole("button", { name: /^Mulai tur \(\d+ langkah\)$/ });
}

function panelTrigger(page: Page) {
  return page.getByRole("button", { name: /^Di balik layar \(\d+\)$/ });
}

function panel(page: Page) {
  return page.getByRole("dialog", { name: "Di balik layar halaman ini" });
}

/**
 * `?guide=on` only lands after an effect runs (`use-guide-storage.ts` keeps first paint matching
 * the server), so every read here waits on a locator rather than taking a single un-retried
 * count — the same race that made an early version of the tour spec flake.
 */
async function openPanel(page: Page): Promise<number> {
  await expect(panelTrigger(page)).toBeVisible();
  const label = (await panelTrigger(page).textContent()) ?? "";
  const listed = Number(label.match(/\((\d+)\)/)?.[1]);
  await panelTrigger(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole("listitem")).toHaveCount(listed);
  return listed;
}

async function seedCart(e2e: E2EContext, renterId: string, namePrefix: string): Promise<void> {
  const itemId = await e2e.fixtures.createItem({
    name: `${namePrefix} Camera`,
    categoryName: "Guide Panel",
    rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
  });
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  await e2e.fixtures.addCartLineForUser({ renterId, itemId, period: { start, end } });
}

test.describe("Guide — behind the scenes panel", () => {
  test("GUIDE-007 — the panel covers more of the page than the tour can walk", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Cart");

    await renter.page.goto("/cart?guide=on");
    await expect(tourLauncher(renter.page)).toBeVisible();
    const mounted = await anchors(renter.page).count();

    // The whole point of the panel: the tour can only visit anchors this page mounted, while
    // the panel lists everything `entry.pages` says applies here. Equal counts would mean the
    // page-scoped selection had quietly collapsed back to "just the anchors".
    const listed = await openPanel(renter.page);
    expect(listed).toBeGreaterThan(mounted);
  });

  test("GUIDE-008 — entries with no on-page marker are listed and labelled as such", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Unanchored");

    await renter.page.goto("/cart?guide=on");
    await openPanel(renter.page);

    const dialog = panel(renter.page);
    await expect(dialog.getByText("Tanpa penanda di halaman ini").first()).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Tunjukkan di halaman" }).first()).toBeVisible();

    // Each row still carries its own citations, so an unanchored entry is not a second-class one.
    await dialog.getByRole("button", { name: "Lihat detail teknis" }).first().click();
    await expect(dialog.getByText("src/modules/", { exact: false }).first()).toBeVisible();
  });

  test("GUIDE-009 — jumping from the panel highlights the anchor and hands over to the tour", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Jump");

    await renter.page.goto("/cart?guide=on");
    await openPanel(renter.page);

    await panel(renter.page).getByRole("button", { name: "Tunjukkan di halaman" }).first().click();

    await expect(panel(renter.page)).toBeHidden();
    // Reuses the tour's own active-step state rather than a second highlight system.
    await expect(renter.page.locator("[data-guide-active]")).toHaveCount(1);
    await expect(renter.page.getByRole("region", { name: "Tur panduan portofolio" })).toBeVisible();
  });

  test("GUIDE-010 — the dock never shows the panel trigger on top of a running tour", async ({
    e2e,
  }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Dock");

    await renter.page.goto("/cart?guide=on");
    await expect(panelTrigger(renter.page)).toBeVisible();

    await tourLauncher(renter.page).click();
    const tour = renter.page.getByRole("region", { name: "Tur panduan portofolio" });
    await expect(tour).toBeVisible();
    await expect(panelTrigger(renter.page)).toHaveCount(0);

    await tour.getByRole("button", { name: "Tutup tur" }).click();
    await expect(panelTrigger(renter.page)).toBeVisible();
  });

  test("GUIDE-011 — the listed entries follow the route, not one global list", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Route");

    await renter.page.goto("/cart?guide=on");
    await openPanel(renter.page);
    const cartTitles = await panel(renter.page).getByRole("listitem").allInnerTexts();
    await renter.page.keyboard.press("Escape");
    await expect(panel(renter.page)).toBeHidden();

    await renter.page.goto("/checkout?guide=on");
    await openPanel(renter.page);
    const checkoutTitles = await panel(renter.page).getByRole("listitem").allInnerTexts();

    expect(checkoutTitles).not.toEqual(cartTitles);
    // A cart-only entry must not leak onto checkout: `pages` is what scopes them.
    expect(cartTitles.join("\n")).toContain("promo yang tidak valid");
    expect(checkoutTitles.join("\n")).not.toContain("promo yang tidak valid");
  });

  test("GUIDE-012 — no panel trigger exists while the guide is switched off", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await seedCart(e2e, renter.userId, "Guide Panel Off");

    await renter.page.goto("/cart?guide=off");
    await expect(renter.page.getByRole("heading", { name: "Kode promo" })).toBeVisible();
    await expect(panelTrigger(renter.page)).toHaveCount(0);
  });
});
