import { test, expect } from "./fixtures";

const IMAGE_URLS = [
  "https://placehold.co/600x600/png?text=RentHub+Hero",
  "https://placehold.co/600x600/png?text=RentHub+Detail",
];

function itemLink(page: import("@playwright/test").Page, itemName: string) {
  const escapedName = itemName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.getByRole("link", { name: new RegExp(`^${escapedName}(?:\\s|$)`) });
}

async function itemCardSlugs(page: import("@playwright/test").Page): Promise<string[]> {
  return page.locator('a[href^="/items/"]').evaluateAll((links) =>
    links.map((link) => new URL((link as HTMLAnchorElement).href).pathname.split("/").pop() ?? ""),
  );
}

test.describe.configure({ mode: "serial" });

test.describe("Task 2 — Public + Catalog", () => {
  // PUBLIC-001's populated-state half lives here (parallel-safe: it only asserts its own
  // fixture's link is present, which tolerates other tests' concurrent catalog data). The
  // empty-state half needs the WHOLE database to have zero categories/items, which no test
  // can guarantee under `fullyParallel` — see `e2e/public-landing-empty.spec.ts`.
  test("PUBLIC-001 — render populated marketplace landing state", async ({ page, e2e }) => {
    const itemId = await e2e.fixtures.createItem({
      name: "Landing Camera",
      categoryName: "Landing Cameras",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 100_000n },
    });
    const routeData = await e2e.fixtures.getItemRouteData(itemId);

    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sewa barang apa saja, kapan saja" })).toBeVisible();
    await expect(page.getByRole("link", { name: routeData.categoryName, exact: true })).toHaveAttribute(
      "href",
      `/categories/${routeData.categorySlug}`,
    );
    await expect(itemLink(page, routeData.itemName)).toHaveAttribute(
      "href",
      `/items/${routeData.itemSlug}`,
    );
  });

  test("PUBLIC-002 — search by keyword and change result sorting through URL state", async ({ page, e2e }) => {
    // A distinguishing token, not the generic "Camera" every other spec file's items also use
    // (Task 7 hardening finding: under the full suite's parallel load, Postgres's trigram
    // fallback (`postgres-provider.ts` — full-text plus typo-tolerant similarity matching)
    // returns other concurrently-running tests' "* Camera"-named items too, breaking the
    // exact-two-results assertion below). A fresh random token keeps the multi-word search
    // coverage this case exists for, while being unmatchable by anything else in the run.
    const token = `Zx${Math.random().toString(36).slice(2, 8)}`;
    const cheapId = await e2e.fixtures.createItem({
      name: `Catalog ${token} Cheap`,
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 10_000n },
    });
    const expensiveId = await e2e.fixtures.createItem({
      name: `Catalog ${token} Premium`,
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 90_000n },
    });
    const cheap = await e2e.fixtures.getItemRouteData(cheapId);
    const expensive = await e2e.fixtures.getItemRouteData(expensiveId);
    const query = `Catalog ${token}`;

    await page.goto("/");
    await page.getByPlaceholder("Cari barang untuk disewa...").fill(query);
    await page.getByPlaceholder("Cari barang untuk disewa...").press("Enter");
    await expect(page).toHaveURL(new RegExp(`/search\\?q=Catalog(?:%20|\\+)${token}`));
    await expect(page.getByRole("heading", { name: `Hasil untuk "${query}"` })).toBeVisible();
    await expect(itemLink(page, cheap.itemName)).toBeVisible();
    await expect(itemLink(page, expensive.itemName)).toBeVisible();

    const sort = page.locator("select");
    for (const value of ["relevance", "popular", "price_asc", "price_desc"]) {
      // `next dev`'s first-compile hydration race (documented elsewhere in this suite as
      // `fillDateTimeLocalFields`) also affects this `<select>`: selecting "relevance" — the
      // value the DOM already shows server-rendered — sets the native value correctly even
      // before hydration commits, but the React `onChange` that pushes `sort=relevance` into
      // the URL only fires once hydration has actually attached. Retry rides out that window
      // without weakening the final URL assertion.
      await expect(async () => {
        await sort.selectOption(value);
        await expect(sort).toHaveValue(value);
        await expect(page).toHaveURL(new RegExp(`sort=${value}`));
      }).toPass({ timeout: 15_000 });
    }

    await sort.selectOption("price_asc");
    await expect.poll(() => itemCardSlugs(page)).toEqual([cheap.itemSlug, expensive.itemSlug]);
    await sort.selectOption("price_desc");
    await expect.poll(() => itemCardSlugs(page)).toEqual([expensive.itemSlug, cheap.itemSlug]);

    await page.reload();
    await expect(sort).toHaveValue("price_desc");
    await page.goBack();
    await expect(page).toHaveURL(/sort=price_asc/);
    await page.goForward();
    await expect(page).toHaveURL(/sort=price_desc/);
  });

  test("PUBLIC-003 — show the correct no-criteria and no-results search states", async ({ page }) => {
    await page.goto("/search");
    await expect(page.getByText("Ketik kata kunci atau atur lokasi untuk mencari", { exact: true })).toBeVisible();

    await page.goto("/search?q=definitely-no-renthub-result");
    await expect(page.getByText("Tidak ada hasil untuk pencarian ini", { exact: true })).toBeVisible();
    await expect(page.getByText("Coba hapus filter atau gunakan kata kunci lain.", { exact: true })).toBeVisible();
  });

  test("PUBLIC-004 — apply, persist, and clear location-radius search filters", async ({ page, e2e }) => {
    // Design audit (Phase 6.5 finding #2 / Phase 9a) — the raw Latitude/Longitude/Radius
    // inputs this test used to drive were replaced by a city picker (`search-filters.tsx`);
    // "nearby" is seeded at the picker's own "Jakarta" coordinates so selecting that option
    // is a real UI interaction, not a coordinate the picker can't actually produce.
    const nearbyId = await e2e.fixtures.createItem({
      name: "Geo Camera Nearby",
      storeLatitude: -6.2088,
      storeLongitude: 106.8456,
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 20_000n },
    });
    const distantId = await e2e.fixtures.createItem({
      name: "Geo Camera Distant",
      storeLatitude: -6.9,
      storeLongitude: 107.6,
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 30_000n },
    });
    const nearby = await e2e.fixtures.getItemRouteData(nearbyId);
    const distant = await e2e.fixtures.getItemRouteData(distantId);

    await page.goto("/search?q=Geo+Camera");
    await page.getByRole("button", { name: "Pilih lokasi" }).click();
    await page.getByRole("button", { name: "Jakarta", exact: true }).click();

    await expect(page).toHaveURL(/lat=-6\.2088/);
    const filteredUrl = new URL(page.url());
    expect(filteredUrl.searchParams.get("lng")).toBe("106.8456");
    expect(filteredUrl.searchParams.get("radiusKm")).toBe("25");
    expect(filteredUrl.searchParams.get("sort")).toBe("relevance");
    await expect(itemLink(page, nearby.itemName)).toBeVisible();
    await expect(itemLink(page, distant.itemName)).toHaveCount(0);

    await page.reload();
    // Persisted: the trigger itself now reads the matched city name instead of "Pilih lokasi".
    await expect(page.getByRole("button", { name: "Jakarta", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Jakarta", exact: true }).click();
    await page.getByRole("button", { name: "Hapus lokasi", exact: true }).click();
    await expect(page).not.toHaveURL(/lat=|lng=|radiusKm=/);
    await expect(itemLink(page, nearby.itemName)).toBeVisible();
    await expect(itemLink(page, distant.itemName)).toBeVisible();
  });

  test("PUBLIC-005 — handle geolocation success, denial, and unavailable browser APIs", async ({ page, baseURL }) => {
    // Design audit (Phase 6.5 finding #2 / Phase 9a) — "Gunakan lokasi saya" moved inside the
    // location picker dialog (`search-filters.tsx`), so every case here opens it first via
    // the "Pilih lokasi" trigger before clicking through to the geolocation button.
    const origin = new URL(baseURL ?? "http://localhost:3100").origin;
    await page.context().grantPermissions(["geolocation"], { origin });
    await page.context().setGeolocation({ latitude: -6.2, longitude: 106.8167 });
    await page.goto("/search");
    await page.getByRole("button", { name: "Pilih lokasi" }).click();
    await page.getByRole("button", { name: "Gunakan lokasi saya", exact: true }).click();
    await expect(page).toHaveURL(/lat=-6\.2/);
    await expect(page).toHaveURL(/lng=106\.8167/);

    const deniedPage = await page.context().newPage();
    await deniedPage.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "geolocation", {
        configurable: true,
        get: () => ({ getCurrentPosition: (_success: unknown, error: (value: { code: number }) => void) => error({ code: 1 }) }),
      });
    });
    try {
      await deniedPage.goto("/search");
      await deniedPage.getByRole("button", { name: "Pilih lokasi" }).click();
      await deniedPage.getByRole("button", { name: "Gunakan lokasi saya", exact: true }).click();
      await expect(deniedPage.locator("[data-sonner-toast]")).toContainText("Gagal membaca lokasi");
    } finally {
      await deniedPage.close();
    }

    const unavailablePage = await page.context().newPage();
    await unavailablePage.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "geolocation", {
        configurable: true,
        get: () => undefined,
      });
    });
    try {
      await unavailablePage.goto("/search");
      await unavailablePage.getByRole("button", { name: "Pilih lokasi" }).click();
      await unavailablePage.getByRole("button", { name: "Gunakan lokasi saya", exact: true }).click();
      await expect(unavailablePage.locator("[data-sonner-toast]")).toContainText("tidak mendukung geolokasi");
    } finally {
      await unavailablePage.close();
    }
  });

  test("PUBLIC-006 — browse a category and handle an empty category", async ({ page, e2e }) => {
    const populatedId = await e2e.fixtures.createItem({
      name: "Category Camera",
      categoryName: "Category Cameras",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 25_000n },
    });
    const emptyId = await e2e.fixtures.createItem({
      name: "Unpublished Category Item",
      categoryName: "Empty Category",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 25_000n },
    });
    const populated = await e2e.fixtures.getItemRouteData(populatedId);
    const empty = await e2e.fixtures.getItemRouteData(emptyId);
    await e2e.fixtures.setItemPublished(emptyId, false);

    await page.goto(`/categories/${populated.categorySlug}`);
    await expect(page.getByRole("heading", { name: `Sewa ${populated.categoryName}` })).toBeVisible();
    await expect(itemLink(page, populated.itemName)).toBeVisible();

    await page.goto(`/categories/${empty.categorySlug}`);
    await expect(page.getByRole("heading", { name: `Sewa ${empty.categoryName}` })).toBeVisible();
    await expect(page.getByText("Belum ada item di kategori ini", { exact: true })).toBeVisible();

    await page.goto(`/categories/unknown-${e2e.namespace}`);
    await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "This page could not be found." })).toBeVisible();
  });

  test("PUBLIC-007 — view an active store and its published catalog", async ({ page, e2e }) => {
    const populatedId = await e2e.fixtures.createItem({
      name: "Store Camera",
      storeName: "Active Camera Store",
      storeDescription: "A curated camera rental store.",
      storeCity: "Bandung",
      storeProvince: "Jawa Barat",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 40_000n },
    });
    const emptyId = await e2e.fixtures.createItem({
      name: "Unpublished Store Item",
      storeName: "Empty Active Store",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 40_000n },
    });
    const populated = await e2e.fixtures.getItemRouteData(populatedId);
    const empty = await e2e.fixtures.getItemRouteData(emptyId);
    await e2e.fixtures.setItemPublished(emptyId, false);

    await page.goto(`/stores/${populated.storeSlug}`);
    await expect(page.getByRole("heading", { name: populated.storeName })).toBeVisible();
    await expect(page.getByText("Bandung, Jawa Barat", { exact: true })).toBeVisible();
    await expect(page.getByText("A curated camera rental store.", { exact: true })).toBeVisible();
    await expect(itemLink(page, populated.itemName)).toBeVisible();
    await expect(page.getByText(/ulasan\)/)).toHaveCount(0);

    await page.goto(`/stores/${empty.storeSlug}`);
    await expect(page.getByRole("heading", { name: empty.storeName })).toBeVisible();
    await expect(page.getByText("Toko ini belum punya item yang dipublikasikan", { exact: true })).toBeVisible();
    await e2e.fixtures.setStoreActive(empty.storeId, false);
    await page.goto(`/stores/${empty.storeSlug}`);
    await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "This page could not be found." })).toBeVisible();
  });

  test("PUBLIC-008 — inspect published item details, rental tiers, policy, and reviews", async ({ page, e2e }) => {
    const itemId = await e2e.fixtures.createItem({
      name: "Detailed Camera",
      description: "A detailed camera description for catalog coverage.",
      storeName: "Detailed Camera Store",
      rentalPriceTiers: [
        { minDurationHours: 1, maxDurationHours: 24, billingUnitHours: 1, pricePerUnit: 15_000n },
        { minDurationHours: 24, pricePerUnit: 100_000n },
      ],
      cancellationPolicyTiers: [
        { minHoursBeforeStart: 48, refundPercent: 90 },
        { minHoursBeforeStart: 12, refundPercent: 50 },
      ],
      imageUrls: IMAGE_URLS,
    });
    const routeData = await e2e.fixtures.getItemRouteData(itemId);

    await page.goto(`/items/${routeData.itemSlug}`);
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toBeVisible();
    await expect(page.getByRole("heading", { name: routeData.itemName })).toBeVisible();
    await expect(page.getByRole("link", { name: routeData.storeName, exact: true })).toBeVisible();
    await expect(page.getByText("Rp 15.000 / jam", { exact: true })).toBeVisible();
    await expect(page.getByText("A detailed camera description for catalog coverage.", { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: routeData.itemName, exact: true })).toHaveAttribute("alt", routeData.itemName);
    await expect(page.getByText("Kebijakan pembatalan: Fixture Policy", { exact: true })).toBeVisible();
    await expect(page.getByText("90% refund sewa", { exact: true })).toBeVisible();
    await expect(page.getByText("50% refund sewa", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tarif sewa" })).toBeVisible();
    await expect(page.getByText("Belum ada ulasan untuk item ini.", { exact: true })).toBeVisible();

    const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb" });
    await breadcrumb.getByRole("link", { name: routeData.storeName, exact: true }).click();
    await expect(page).toHaveURL(`/stores/${routeData.storeSlug}`);
    await page.goBack();
    await breadcrumb.getByRole("link", { name: "Beranda", exact: true }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test("PUBLIC-009 — enforce the signed-out and no-address rental gates", async ({ page, e2e }) => {
    const itemId = await e2e.fixtures.createItem({
      name: "Gated Camera",
      rentalPriceTier: { minDurationHours: 24, pricePerUnit: 30_000n },
    });
    const routeData = await e2e.fixtures.getItemRouteData(itemId);

    await page.goto(`/items/${routeData.itemSlug}`);
    await expect(page.getByRole("button", { name: "Masuk untuk menyewa", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Masuk untuk menyewa", exact: true }).click();
    await expect(page).toHaveURL(/\/sign-in$/);

    const renter = await e2e.persona("renterAddressless");
    await renter.page.goto(`/items/${routeData.itemSlug}`);
    await expect(renter.page.getByText("Tambahkan alamat pengiriman dulu sebelum menyewa.", { exact: true })).toBeVisible();
    await renter.page.getByRole("button", { name: "Kelola alamat", exact: true }).click();
    await expect(renter.page).toHaveURL(/\/account\/addresses$/);
    await renter.page.getByLabel("Label").fill("E2E Rental Address");
    await renter.page.getByLabel("Alamat lengkap").fill("Jl. E2E Rental No. 1");
    await renter.page.getByLabel("Kota").fill("Jakarta");
    await renter.page.getByLabel("Provinsi").fill("DKI Jakarta");
    await renter.page.getByLabel("Kode pos").fill("10110");
    await renter.page.getByRole("button", { name: "Tambah alamat", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Alamat berhasil ditambahkan.");

    await renter.page.goto(`/items/${routeData.itemSlug}`);
    await expect(renter.page.getByLabel("Jumlah unit")).toBeVisible();
    await expect(renter.page.getByText("Alamat pengiriman", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true })).toBeEnabled();
  });
});
