import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-03-10T03:00:00.000Z"),
  end: new Date("2030-03-12T03:00:00.000Z"),
};

/**
 * Same hydration-race-safe helper as `e2e/order-account.spec.ts`'s `fillDateTimeLocalFields`
 * — duplicated locally rather than shared, matching how each Task's spec file already owns
 * its own small helpers.
 */
async function fillDateTimeLocalFields(page: Page, fields: [label: string, value: string][]): Promise<void> {
  await expect(async () => {
    for (const [label, value] of fields) {
      await page.getByLabel(label).fill(value);
    }
    await page.waitForTimeout(250);
    for (const [label, value] of fields) {
      await expect(page.getByLabel(label)).toHaveValue(value);
    }
  }).toPass({ timeout: 15_000 });
}

test.describe.configure({ mode: "serial" });

test.describe("Task 5 — Vendor", () => {
  test("VENDOR-001 — enforce full verification before store onboarding", async ({ e2e }) => {
    const unverified = await e2e.persona("renterAddressless");
    await unverified.page.goto("/vendor/stores/new");
    await expect(unverified.page.getByRole("heading", { name: "Buat Toko" })).toBeVisible();
    await unverified.page.getByLabel("Nama toko").fill("Toko Belum Verifikasi");
    await unverified.page.getByLabel("Kota").fill("Jakarta");
    await unverified.page.getByLabel("Provinsi").fill("DKI Jakarta");
    await unverified.page.getByRole("button", { name: "Buat toko", exact: true }).click();
    const toast = unverified.page.locator("[data-sonner-toast]");
    await expect(toast).toContainText("Selesaikan verifikasi identitas terlebih dahulu");
    await expect(unverified.page).toHaveURL(/\/vendor\/stores\/new$/);

    const owner = await e2e.persona("vendorOwner");
    await owner.page.goto("/vendor/stores/new");
    await expect(owner.page).toHaveURL(/\/vendor\/dashboard$/);
  });

  test("VENDOR-002 — create a store, then edit its location", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorNoStore");

    await vendor.page.goto("/vendor/stores/new");
    await vendor.page.getByLabel("Nama toko").fill("Toko Baru E2E");
    await vendor.page.getByLabel("Kota").fill("Bandung");
    await vendor.page.getByLabel("Provinsi").fill("Jawa Barat");
    await vendor.page.getByPlaceholder("Latitude").fill("999");
    await vendor.page.getByPlaceholder("Longitude").fill("10");
    await vendor.page.getByRole("button", { name: "Buat toko", exact: true }).click();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Latitude harus -90..90" })).toBeVisible();
    await expect(vendor.page).toHaveURL(/\/vendor\/stores\/new$/);

    await vendor.page.getByPlaceholder("Latitude").fill("-6.9");
    await vendor.page.getByRole("button", { name: "Buat toko", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Toko berhasil dibuat." })).toBeVisible();
    await expect(vendor.page).toHaveURL(/\/vendor\/dashboard$/);
    await expect(vendor.page.getByRole("heading", { name: "Toko Baru E2E" })).toBeVisible();
    await expect(vendor.page.getByText("Bandung, Jawa Barat", { exact: true })).toBeVisible();

    // Submitting store creation again redirects away — a user who already owns a store
    // belongs on the dashboard, not the onboarding form.
    await vendor.page.goto("/vendor/stores/new");
    await expect(vendor.page).toHaveURL(/\/vendor\/dashboard$/);

    // Manual location edit.
    await vendor.page.goto("/vendor/dashboard");
    const latInput = vendor.page.getByPlaceholder("Latitude");
    const lngInput = vendor.page.getByPlaceholder("Longitude");
    await latInput.fill("-6.914744");
    await lngInput.fill("107.60981");
    await vendor.page.getByRole("button", { name: "Simpan", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Pinpoint toko disimpan." })).toBeVisible();
    await vendor.page.reload();
    await expect(vendor.page.getByPlaceholder("Latitude")).toHaveValue("-6.914744");
    await expect(vendor.page.getByPlaceholder("Longitude")).toHaveValue("107.60981");

    // Geolocation denied leaves existing coordinates untouched.
    await vendor.page.context().setGeolocation(undefined as never).catch(() => {});
    await vendor.page.addInitScript(() => {
      Object.defineProperty(navigator, "geolocation", {
        value: {
          getCurrentPosition: (_success: unknown, error: (err: { code: number }) => void) => error({ code: 1 }),
        },
        configurable: true,
      });
    });
    await vendor.page.reload();
    await vendor.page.getByRole("button", { name: "Gunakan lokasi saya", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Gagal membaca lokasi" })).toBeVisible();
    await expect(vendor.page.getByPlaceholder("Latitude")).toHaveValue("-6.914744");
  });

  test("VENDOR-003 — render vendor dashboard with metrics and attention queue", async ({ e2e }) => {
    // A store that has never received an order — guaranteed empty, unlike the shared
    // `vendorOwner` store which other spec files also drive orders through.
    const fresh = await e2e.persona("vendorNoStore");
    await fresh.page.goto("/vendor/dashboard");
    await expect(fresh.page.getByText("Saldo tersedia", { exact: true })).toBeVisible();
    await expect(fresh.page.getByText("Saldo tertahan", { exact: true })).toBeVisible();
    await expect(fresh.page.getByText("Dicairkan setelah pesanan selesai", { exact: true })).toBeVisible();
    await expect(fresh.page.getByRole("link", { name: "Cairkan dana", exact: true })).toHaveAttribute("href", "/vendor/withdrawals");
    await expect(fresh.page.getByText("Belum ada aktivitas", { exact: true })).toBeVisible();
    await expect(fresh.page.getByText("Pesanan baru akan muncul di sini.", { exact: true })).toBeVisible();
    await expect(fresh.page.getByRole("link", { name: "Tambah item baru", exact: true })).toHaveAttribute("href", "/vendor/items/new");

    // Attention queue: an awaiting-confirmation line for the shared `vendorOwner`, asserted
    // by unique name only — other concurrent activity on this shared store must not matter.
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Dashboard Attention Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);

    await vendor.page.goto("/vendor/dashboard");
    await expect(vendor.page.getByText("Dashboard Attention Camera", { exact: true })).toBeVisible();
    await vendor.page.getByText("Dashboard Attention Camera", { exact: true }).click();
    await expect(vendor.page).toHaveURL(new RegExp(`/vendor/orders/${orderLineId}$`));

    // No-store user is routed to onboarding.
    const noStoreCheck = await e2e.persona("renterReady");
    await noStoreCheck.page.goto("/vendor/dashboard");
    await expect(noStoreCheck.page).toHaveURL(/\/vendor\/stores\/new$/);
  });

  test("VENDOR-004 — item info step validation and dependent subcategory selector", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const taxoA = await e2e.fixtures.createTaxonomy();
    const taxoB = await e2e.fixtures.createTaxonomy();

    await vendor.page.goto("/vendor/items/new");
    await expect(vendor.page.getByRole("heading", { name: "Tambah Item" })).toBeVisible();

    // Required fields missing.
    await vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true }).click();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Nama item wajib diisi" })).toBeVisible();
    await expect(vendor.page.getByRole("alert").filter({ hasText: /^Kategori wajib dipilih$/ })).toBeVisible();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Satuan wajib dipilih" })).toBeVisible();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Kebijakan pembatalan wajib dipilih" })).toBeVisible();

    // Subcategory is disabled until a category is chosen, and options depend on it.
    const subcategorySelect = vendor.page.getByLabel("Sub-kategori");
    await expect(subcategorySelect).toBeDisabled();
    await vendor.page.getByLabel("Kategori", { exact: true }).selectOption({ label: taxoA.categoryName });
    await expect(subcategorySelect).toBeEnabled();
    await expect(subcategorySelect.locator("option", { hasText: taxoA.subcategoryName })).toHaveCount(1);
    await expect(subcategorySelect.locator("option", { hasText: taxoB.subcategoryName })).toHaveCount(0);

    // Invalid numeric values.
    await vendor.page.getByLabel("Nama item").fill("Wizard Validation Camera");
    await subcategorySelect.selectOption({ label: taxoA.subcategoryName });
    await vendor.page.getByLabel("Satuan").selectOption({ label: taxoA.unitName });
    await vendor.page.getByLabel("Kebijakan pembatalan").selectOption({ label: taxoA.policyName });
    await vendor.page.getByLabel("Jumlah unit").fill("0");
    await vendor.page.getByLabel("Deposit (Rp)").fill("abc");
    await vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true }).click();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Jumlah harus lebih dari 0" })).toBeVisible();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "Harus berupa angka bulat non-negatif" }).first()).toBeVisible();

    // Valid data advances to the image step without losing the already-selected category.
    await vendor.page.getByLabel("Jumlah unit").fill("2");
    await vendor.page.getByLabel("Deposit (Rp)").fill("0");
    await vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Info item tersimpan. Lanjut tambah gambar." })).toBeVisible();
    await expect(vendor.page.getByText("2. Gambar Item", { exact: true })).toBeVisible();

    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    await e2e.fixtures.findItemIdByName(store.storeId, "Wizard Validation Camera");
  });

  test("VENDOR-005 — add images and tiers, then publish a valid item", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const taxo = await e2e.fixtures.createTaxonomy();

    await vendor.page.goto("/vendor/items/new");
    await vendor.page.getByLabel("Nama item").fill("Wizard Publish Camera");
    await vendor.page.getByLabel("Kategori", { exact: true }).selectOption({ label: taxo.categoryName });
    await vendor.page.getByLabel("Sub-kategori").selectOption({ label: taxo.subcategoryName });
    await vendor.page.getByLabel("Satuan").selectOption({ label: taxo.unitName });
    await vendor.page.getByLabel("Kebijakan pembatalan").selectOption({ label: taxo.policyName });
    await vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true }).click();
    await expect(vendor.page.getByText("2. Gambar Item", { exact: true })).toBeVisible();

    // Invalid URL is rejected.
    await vendor.page.getByPlaceholder("https://...").fill("not-a-url");
    await vendor.page.getByRole("button", { name: "Tambah", exact: true }).click();
    await expect(vendor.page.getByRole("alert").filter({ hasText: "URL tidak valid" })).toBeVisible();

    // Valid image advances to tiers.
    await vendor.page.getByPlaceholder("https://...").fill("https://example.test/e2e/wizard-camera.jpg");
    await vendor.page.getByRole("button", { name: "Tambah", exact: true }).click();
    await expect(vendor.page.getByText("3. Tarif Sewa", { exact: true })).toBeVisible();

    // First tier, then a second tier — multiple tiers should list and both count toward the checklist.
    await vendor.page.getByLabel("Durasi minimum (jam)").fill("24");
    await vendor.page.getByLabel("Harga per satuan (Rp)").fill("100000");
    await vendor.page.getByRole("button", { name: "Tambah tarif", exact: true }).click();
    await expect(vendor.page.getByText("4. Publikasikan", { exact: true })).toBeVisible();

    // Checklist shows both prerequisites complete and store active.
    await expect(vendor.page.getByText("Gambar ditambahkan", { exact: false })).toBeVisible();
    await expect(vendor.page.getByText("Tarif sewa ditambahkan", { exact: false })).toBeVisible();
    await expect(vendor.page.getByText("Toko aktif", { exact: false })).toBeVisible();

    const publishButton = vendor.page.getByRole("button", { name: "Publikasikan item", exact: true });
    await expect(publishButton).toBeEnabled();
    await publishButton.click();
    await expect(
      vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item berhasil dipublikasikan." }),
    ).toBeVisible();
    await expect(vendor.page).toHaveURL(/\/vendor\/items$/);

    // The published item is visible and rentable in the public catalog. The wizard never
    // surfaces the new item's id directly, so resolve it from the items list's edit link.
    await vendor.page.goto("/vendor/items");
    await vendor.page.getByText("Wizard Publish Camera", { exact: true }).click();
    await vendor.page.waitForURL(/\/vendor\/items\/[^/]+\/edit$/);
    const itemId = /\/vendor\/items\/([^/]+)\/edit/.exec(vendor.page.url())?.[1];
    if (!itemId) throw new Error("Could not resolve the published item id from the edit URL.");
    e2e.fixtures.trackItem(itemId);
    const itemRoute = await e2e.fixtures.getItemRouteData(itemId);

    await vendor.page.goto(`/items/${itemRoute.itemSlug}`);
    await expect(vendor.page.getByRole("heading", { name: "Wizard Publish Camera" })).toBeVisible();
  });

  test("VENDOR-006 — keep publishing blocked or show a recoverable error when prerequisites are missing", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    // Draft with no image/tier yet — publish step is unreachable until both exist, so the
    // checklist itself is the guard here (the wizard steps THROUGH missing prerequisites).
    const draftItemId = await e2e.fixtures.createDraftItem({ storeId: store.storeId, vendorUserId: vendor.userId, name: "Missing Prereq Item" });
    await vendor.page.goto(`/vendor/items/${draftItemId}/edit`);
    await expect(vendor.page.getByText("2. Gambar Item", { exact: true })).toBeVisible();
    await e2e.fixtures.addItemImageViaService(draftItemId, vendor.userId);
    await vendor.page.reload();
    await expect(vendor.page.getByText("3. Tarif Sewa", { exact: true })).toBeVisible();

    // Root-cause case: store becomes inactive AFTER the checklist rendered `storeIsActive`
    // as true, but BEFORE the publish click reaches the server — a page that never reloaded
    // in between. `publishItem`'s rejection must reach the toast in Indonesian (fixed:
    // `canPublishItem`/`publishItem` used to join raw English reasons into the `ConflictError`).
    await e2e.fixtures.addRentalPriceTierViaService(draftItemId, vendor.userId, TIER);
    await vendor.page.reload();
    await expect(vendor.page.getByText("4. Publikasikan", { exact: true })).toBeVisible();
    await e2e.fixtures.setStoreActive(store.storeId, false);
    const publishButton = vendor.page.getByRole("button", { name: "Publikasikan item", exact: true });
    // The checklist itself still reflects the stale (active) prop — the badge does not poll.
    await expect(vendor.page.getByText("Toko aktif", { exact: false })).toBeVisible();
    await publishButton.click();
    const toast = vendor.page.locator("[data-sonner-toast]");
    await expect(toast).toContainText("Toko harus aktif");
    await expect(toast).not.toContainText("Store must be active");
    await expect(toast).not.toContainText("Cannot publish item:");

    // Correct the prerequisite and retry.
    await e2e.fixtures.setStoreActive(store.storeId, true);
    await vendor.page.reload();
    await expect(vendor.page.getByRole("button", { name: "Publikasikan item", exact: true })).toBeEnabled();
    await vendor.page.getByRole("button", { name: "Publikasikan item", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item berhasil dipublikasikan." })).toBeVisible();
  });

  test("VENDOR-007 — edit a draft's image/tier data and create a block slot", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const draftItemId = await e2e.fixtures.createDraftItem({
      storeId: store.storeId,
      vendorUserId: vendor.userId,
      name: "Edit Draft Item",
      quantity: 2,
    });
    await e2e.fixtures.addItemImageViaService(draftItemId, vendor.userId, "https://example.test/e2e/existing.jpg");

    await vendor.page.goto(`/vendor/items/${draftItemId}/edit`);
    await expect(vendor.page.getByRole("heading", { name: "Edit Item — Edit Draft Item" })).toBeVisible();
    // The wizard resumes at the tier step — one image already exists.
    await expect(vendor.page.getByText("3. Tarif Sewa", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("https://example.test/e2e/existing.jpg", { exact: true })).toHaveCount(0);

    await vendor.page.getByLabel("Durasi minimum (jam)").fill("24");
    await vendor.page.getByLabel("Harga per satuan (Rp)").fill("50000");
    await vendor.page.getByRole("button", { name: "Tambah tarif", exact: true }).click();
    await expect(vendor.page.getByText("4. Publikasikan", { exact: true })).toBeVisible();

    // Block slot form is present regardless of wizard step.
    await expect(vendor.page.getByRole("heading", { name: "Blokir tanggal" })).toBeVisible();
    await fillDateTimeLocalFields(vendor.page, [
      ["Mulai", "2030-04-01T00:00"],
      ["Selesai", "2030-04-05T00:00"],
    ]);
    await vendor.page.getByLabel(/^Slot/).fill("0");
    await vendor.page.getByRole("button", { name: "Blokir slot", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Slot berhasil diblokir." })).toBeVisible();

    // Reversed dates are rejected client-side without reaching the server.
    await fillDateTimeLocalFields(vendor.page, [
      ["Mulai", "2030-05-05T00:00"],
      ["Selesai", "2030-05-01T00:00"],
    ]);
    await vendor.page.getByRole("button", { name: "Blokir slot", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Waktu mulai harus lebih awal dari waktu selesai." })).toBeVisible();

    // Overlapping slot on the SAME slot index is rejected with a friendly conflict message.
    await fillDateTimeLocalFields(vendor.page, [
      ["Mulai", "2030-04-02T00:00"],
      ["Selesai", "2030-04-03T00:00"],
    ]);
    await vendor.page.getByLabel(/^Slot/).fill("0");
    await vendor.page.getByRole("button", { name: "Blokir slot", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").last()).toContainText("Periode tersebut sudah tidak tersedia");

    // The block reduced capacity for slot 0's window only — slot 1 remains free.
    const availableDuringBlock = await e2e.fixtures.getAvailableQtyFor(draftItemId, {
      start: new Date("2030-04-02T00:00:00.000Z"),
      end: new Date("2030-04-03T00:00:00.000Z"),
    });
    expect(availableDuringBlock).toBe(1);

    // Reload — additions persist.
    await vendor.page.reload();
    await expect(vendor.page.getByText("4. Publikasikan", { exact: true })).toBeVisible();

    // Foreign item id uses the scoped not-found boundary (`getItemForEdit` is a plain
    // read-by-id, not vendor-scoped — the page itself must refuse to render another
    // vendor's item, not just hide a link to it).
    const impostor = await e2e.persona("vendorNoStore");
    const response = await impostor.page.goto(`/vendor/items/${draftItemId}/edit`);
    expect(response?.status()).toBe(404);
  });

  test("VENDOR-008 — expose the published-item edit limitation", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const itemId = await e2e.fixtures.createItem({
      name: "Already Published Item",
      storeId: (await e2e.fixtures.getStoreRouteData(vendor.userId)).storeId,
      rentalPriceTier: TIER,
      imageUrls: ["https://example.test/e2e/published.jpg"],
    });

    await vendor.page.goto(`/vendor/items/${itemId}/edit`);
    await expect(vendor.page.getByText("Terpublikasi", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("Item ini sudah aktif dan bisa disewa.", { exact: true })).toBeVisible();
    // No scalar-editing controls are falsely offered.
    await expect(vendor.page.getByLabel("Nama item")).toHaveCount(0);
    await expect(vendor.page.getByRole("button", { name: "Publikasikan item", exact: true })).toHaveCount(0);
    // Block-slot form remains available regardless of published state.
    await expect(vendor.page.getByRole("heading", { name: "Blokir tanggal" })).toBeVisible();

    // No change to base fields occurred through this UI.
    const route = await e2e.fixtures.getItemRouteData(itemId);
    expect(route.itemName).toBe("Already Published Item");
  });

  test("VENDOR-009 — view vendor order queue and scoped order detail", async ({ e2e }) => {
    // Empty-queue: `vendorNoStore`'s store has received no orders from anywhere else in this run.
    const fresh = await e2e.persona("vendorNoStore");
    await fresh.page.goto("/vendor/orders");
    await expect(fresh.page.getByRole("heading", { name: "Pesanan Masuk" })).toBeVisible();
    await expect(fresh.page.getByText("Belum ada pesanan masuk", { exact: true })).toBeVisible();

    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Queue Detail Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);

    const foreignItemId = await e2e.fixtures.createItem({ name: "Queue Foreign Store Camera", rentalPriceTier: TIER });
    const foreignSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: foreignItemId, period: PERIOD });
    const foreignCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: foreignSeeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: foreignCheckout.paymentIntentId });

    await vendor.page.goto("/vendor/orders");
    await expect(vendor.page.getByText(/Queue Detail Camera × 1/)).toBeVisible();
    await expect(vendor.page.getByText("Queue Foreign Store Camera", { exact: true })).toHaveCount(0);

    await vendor.page.getByText(/Queue Detail Camera × 1/).click();
    await expect(vendor.page).toHaveURL(new RegExp(`/vendor/orders/${orderLineId}$`));
    await expect(vendor.page.getByText("E2E renterReady", { exact: false })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Konfirmasi", exact: true })).toBeVisible();

    // Controlled state update reflects on reload.
    await vendor.page.getByRole("button", { name: "Konfirmasi", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Pesanan dikonfirmasi." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Konfirmasi", exact: true })).toHaveCount(0);

    // Foreign store's order line detail is not reachable by an unrelated vendor.
    const other = await e2e.persona("vendorNoStore");
    await other.page.goto(`/vendor/orders/${orderLineId}`);
    await expect(other.page.getByText("Queue Detail Camera", { exact: true })).toHaveCount(0);
  });

  test("VENDOR-010 — confirm and decline an awaiting-confirmation order", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const confirmItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Confirm Decision Camera", rentalPriceTier: TIER });
    const confirmSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: confirmItemId, period: PERIOD });
    const confirmCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: confirmSeeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: confirmCheckout.paymentIntentId });
    const confirmLineId = await e2e.fixtures.getOrderLineId(confirmCheckout.orderId, confirmItemId);

    await vendor.page.goto(`/vendor/orders/${confirmLineId}`);
    await vendor.page.getByRole("button", { name: "Konfirmasi", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Pesanan dikonfirmasi." })).toBeVisible();
    // `addCartLineForUser` always supplies a destination address, so confirming always takes
    // the courier-delivery branch (`waitingForDelivery`), never self-pickup.
    await expect(vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true })).toBeVisible();

    // Repeated confirm is refused, not a duplicate side effect.
    await vendor.page.reload();
    await expect(vendor.page.getByRole("button", { name: "Konfirmasi", exact: true })).toHaveCount(0);

    const declineItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Decline Refund Camera", rentalPriceTier: TIER });
    const declineSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: declineItemId, period: PERIOD });
    const declineCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: declineSeeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: declineCheckout.paymentIntentId });
    const declineLineId = await e2e.fixtures.getOrderLineId(declineCheckout.orderId, declineItemId);

    await vendor.page.goto(`/vendor/orders/${declineLineId}`);
    await vendor.page.getByRole("button", { name: "Tolak", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Pesanan ditolak, refund 100% diproses." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Tolak", exact: true })).toHaveCount(0);

    await renter.page.goto(`/orders/${declineCheckout.orderId}`);
    await expect(renter.page.getByText("Ditolak toko", { exact: true }).first()).toBeVisible();
  });

  test("VENDOR-011 — complete pickup, dispatch delivery, inspect/finish, and recover from a dispatch failure", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Fulfillment Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkout.orderId,
      paymentIntentId: checkout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });

    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item dikirim ke kurir." })).toBeVisible();
    await expect(vendor.page.getByText("Pelacakan pengiriman", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("Diminta", { exact: true }).first()).toBeVisible();

    await e2e.fixtures.markOrderLineRenting(orderLineId);
    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await vendor.page.getByRole("button", { name: "Periksa & selesaikan", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item diperiksa, jendela sengketa dibuka." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Periksa & selesaikan", exact: true })).toHaveCount(0);

    // Self-pickup branch (Task 7 gap): `confirmOrder` sends a line to `waitingForPickup`
    // instead of `waitingForDelivery` when it has no delivery group — unreachable through
    // the real `addCartLine` service (it always attaches one), so
    // `e2e.fixtures.addSelfPickupCartLineForUser` inserts the ungrouped line directly and
    // lets checkout/confirm run for real. "Serahkan ke penyewa" (`leaveStoreAction`) is a
    // distinct button/action from the courier path's "Kirim via kurir", never exercised
    // before.
    const pickupItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Self Pickup Camera", rentalPriceTier: TIER });
    const pickupSeeded = await e2e.fixtures.addSelfPickupCartLineForUser({ renterId: renter.userId, itemId: pickupItemId, period: PERIOD });
    const pickupCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: pickupSeeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: pickupCheckout.paymentIntentId });
    const pickupOrderLineId = await e2e.fixtures.getOrderLineId(pickupCheckout.orderId);
    await e2e.fixtures.confirmOrderLine({ orderLineId: pickupOrderLineId, vendorUserId: vendor.userId });
    expect(await e2e.fixtures.getOrderLineStatus(pickupOrderLineId)).toBe("waitingForPickup");

    await vendor.page.goto(`/vendor/orders/${pickupOrderLineId}`);
    await expect(vendor.page.getByRole("button", { name: "Serahkan ke penyewa", exact: true })).toBeVisible();
    // Only the pickup action is offered — the courier action never appears for this line.
    await expect(vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true })).toHaveCount(0);
    await vendor.page.getByRole("button", { name: "Serahkan ke penyewa", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item diserahkan ke penyewa." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Serahkan ke penyewa", exact: true })).toHaveCount(0);
    expect(await e2e.fixtures.getOrderLineStatus(pickupOrderLineId)).toBe("renting");

    // Courier capacity failure: an item too heavy for any configured fleet (van tops out at
    // 1000kg/6m³) leaves the line recoverable via the new `retryDispatchAction` button —
    // root-cause fix for a line that used to get stuck at `outForDelivery` with no shipment
    // and no way back.
    //
    // Task 7 closed the `addCartLine`/`fleetId` bypass this scenario used to rely on
    // (`fitsFleet` is now checked unconditionally, auto-selected or explicit) — an
    // over-capacity item genuinely cannot reach checkout anymore, full stop. The only way
    // left to reach a real dispatch-time failure is a weight change AFTER the line already
    // exists (e.g. a vendor listing correction) — the item fits at cart-add time, and
    // dispatch's own independent fleet re-selection runs against its real CURRENT weight,
    // not a bypassed one.
    const heavyItemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Too Heavy For Any Fleet",
      rentalPriceTier: TIER,
      weightKg: 5,
    });
    const heavySeeded = await e2e.fixtures.addCartLineForUser({
      renterId: renter.userId,
      itemId: heavyItemId,
      period: PERIOD,
    });
    const heavyCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: heavySeeded.cartId, renterId: renter.userId });
    const heavyAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: heavyCheckout.orderId,
      paymentIntentId: heavyCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });
    await e2e.fixtures.setItemWeight(heavyItemId, 5000);

    await vendor.page.goto(`/vendor/orders/${heavyAdvance.orderLineId}`);
    await vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true }).click();
    await expect(
      vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Tidak ada fleet yang muat" }),
    ).toBeVisible();
    // The line reached `outForDelivery` (status-first ordering) but has no shipment — the
    // retry button, not a stuck dead end, is offered.
    await vendor.page.reload();
    expect(await e2e.fixtures.getOrderLineStatus(heavyAdvance.orderLineId)).toBe("outForDelivery");
    const retryButton = vendor.page.getByRole("button", { name: "Coba kirim lagi", exact: true });
    await expect(retryButton).toBeVisible();
    // Retrying with the same (still too-heavy) item fails again with the same real reason —
    // never a wrongly-optimistic "berhasil".
    await retryButton.click();
    await expect(
      vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Tidak ada fleet yang muat" }),
    ).toBeVisible();
    await vendor.page.reload();
    await expect(vendor.page.getByRole("button", { name: "Coba kirim lagi", exact: true })).toBeVisible();
  });

  test("VENDOR-012 — decide a renter reschedule request from the vendor order detail", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Reschedule Decision Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkout.orderId,
      paymentIntentId: checkout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });

    await e2e.fixtures.requestRescheduleFor({
      orderLineId,
      renterId: renter.userId,
      kind: "reschedule",
      newPeriod: { start: new Date("2030-06-01T10:00:00.000Z"), end: new Date("2030-06-03T10:00:00.000Z") },
    });

    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await expect(vendor.page.getByText("Permintaan ubah jadwal", { exact: true })).toBeVisible();
    await vendor.page.getByRole("button", { name: "Tolak", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Permintaan ditolak." })).toBeVisible();
    await expect(vendor.page.getByText("Ditolak pemilik", { exact: true })).toBeVisible();
    // A decided request no longer shows active decision controls.
    await expect(vendor.page.getByRole("button", { name: "Setujui", exact: true })).toHaveCount(0);
    await expect(vendor.page.getByRole("button", { name: "Tolak", exact: true })).toHaveCount(0);

    await renter.page.goto(`/orders/${checkout.orderId}`);
    await expect(renter.page.getByText("Ditolak pemilik", { exact: true })).toBeVisible();

    // A second, separate line: approve instead.
    const approveItemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Reschedule Approve Decision Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const approveSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: approveItemId, period: PERIOD });
    const approveCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: approveSeeded.cartId, renterId: renter.userId });
    const approveAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: approveCheckout.orderId,
      paymentIntentId: approveCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });
    await e2e.fixtures.requestRescheduleFor({
      orderLineId: approveAdvance.orderLineId,
      renterId: renter.userId,
      kind: "reschedule",
      newPeriod: { start: new Date("2030-07-01T10:00:00.000Z"), end: new Date("2030-07-03T10:00:00.000Z") },
    });
    await vendor.page.goto(`/vendor/orders/${approveAdvance.orderLineId}`);
    await vendor.page.getByRole("button", { name: "Setujui", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Permintaan disetujui." })).toBeVisible();
  });

  test("VENDOR-013 — handle vendor dispute messaging and submit an eligible renter review", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    // A returned line with an open dispute the renter filed.
    const disputeItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Vendor Dispute Camera", rentalPriceTier: TIER });
    const disputeSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: disputeItemId, period: PERIOD });
    const disputeCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: disputeSeeded.cartId, renterId: renter.userId });
    const disputeAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: disputeCheckout.orderId,
      paymentIntentId: disputeCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "returned",
    });
    await e2e.fixtures.openDisputeFor({
      orderLineId: disputeAdvance.orderLineId,
      openedByUserId: renter.userId,
      reason: "Barang tidak sesuai deskripsi saat diterima",
      claimAmount: 10_000n,
    });

    await vendor.page.goto(`/vendor/orders/${disputeAdvance.orderLineId}`);
    await expect(vendor.page.getByText("Sedang ditinjau", { exact: true })).toBeVisible();
    await vendor.page.getByPlaceholder("Tulis pesan untuk pihak lain dan admin").fill("Kami akan cek kondisi barangnya.");
    await vendor.page.getByRole("button", { name: "Kirim pesan", exact: true }).click();
    await expect(vendor.page.getByText("Kami akan cek kondisi barangnya.", { exact: true })).toBeVisible();

    // Empty message is not offered as a submittable action.
    await expect(vendor.page.getByRole("button", { name: "Kirim pesan", exact: true })).toBeDisabled();

    // A completed, review-eligible line — separate from the dispute one.
    const reviewItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Vendor Review Camera", rentalPriceTier: TIER });
    const reviewSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: reviewItemId, period: PERIOD });
    const reviewCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: reviewSeeded.cartId, renterId: renter.userId });
    const reviewAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: reviewCheckout.orderId,
      paymentIntentId: reviewCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "completed",
    });

    await vendor.page.goto(`/vendor/orders/${reviewAdvance.orderLineId}`);
    await vendor.page.getByRole("button", { name: "Nilai penyewa", exact: true }).click();
    await vendor.page.getByRole("button", { name: "Penilaian: 4", exact: true }).click();
    await vendor.page.getByPlaceholder("Komentar (opsional)").fill("Penyewa kooperatif.");
    await vendor.page.getByRole("button", { name: "Kirim penilaian", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Penilaian tersimpan." })).toBeVisible();

    // Reload — existing-review state, no active form.
    await vendor.page.reload();
    await expect(vendor.page.getByText("Penyewa kooperatif.", { exact: true })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Nilai penyewa", exact: true })).toHaveCount(0);
  });

  test("VENDOR-014 — request a vendor-scope withdrawal with store ownership and debt gates", async ({ e2e }) => {
    // No-store user is routed to onboarding.
    const noStore = await e2e.persona("renterReady");
    await noStore.page.goto("/vendor/withdrawals");
    await expect(noStore.page).toHaveURL(/\/vendor\/stores\/new$/);

    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    await vendor.page.goto("/vendor/withdrawals");
    await expect(vendor.page.getByRole("heading", { name: "Pencairan Dana" })).toBeVisible();
    await expect(vendor.page.getByText("Belum ada rekening tujuan.", { exact: false })).toBeVisible();

    const bankInfoId = await e2e.fixtures.createBankInfo(vendor.userId);
    await vendor.page.reload();
    await expect(vendor.page.getByText("Belum ada saldo yang bisa ditarik.", { exact: true })).toBeVisible();

    await e2e.fixtures.creditVendorAvailable(store.storeId, 500_000n);
    await vendor.page.reload();
    await expect(vendor.page.getByText(/Jumlah \(maks\. Rp\s?500\.000\)/)).toBeVisible();

    // Over-balance is rejected with the real reason, not silently capped.
    await vendor.page.getByPlaceholder("100000").fill("999999999");
    await vendor.page.locator("select").selectOption(bankInfoId);
    await vendor.page.getByRole("button", { name: "Ajukan penarikan", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Saldo tidak cukup" })).toBeVisible();

    // Valid submit is scoped to this store and appears in history.
    await vendor.page.getByPlaceholder("100000").fill("100000");
    await vendor.page.getByRole("button", { name: "Ajukan penarikan", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "diajukan." })).toBeVisible();
    await expect(vendor.page.getByText("Menunggu diproses", { exact: true })).toBeVisible();

    // In-flight gate blocks a second submission even though balance remains.
    await vendor.page.reload();
    await expect(vendor.page.getByText("Masih ada penarikan yang sedang diproses.", { exact: false })).toBeVisible();

    // Bank-account-deletion edge case (Task 5 gap): the VENDOR-scope withdrawal above
    // references this bank account. `deleteUserBankInfo` (src/modules/identity/service.ts)
    // relies on a genuine FK violation, not a scope-aware lookup — `withdrawal_request.
    // bank_info_id` is the same column for renter and vendor scope alike, so the guard
    // that ACCOUNT-006 already proved for a renter-scope withdrawal must hold here too, on
    // the shared `/account/bank-accounts` page reached from a vendor identity.
    await vendor.page.goto("/account/bank-accounts");
    await expect(vendor.page.getByRole("button", { name: "Hapus", exact: true })).toBeVisible();
    await vendor.page.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]")).toContainText("dipakai oleh penarikan dana");
    await vendor.page.reload();
    await expect(vendor.page.getByText("Bank Fixture", { exact: true })).toBeVisible();
    await vendor.page.goto("/vendor/withdrawals");

    // Resolve the withdrawal this test just created before moving on (Task 7 hardening).
    // `vendorOwner` is a SHARED, suite-lifetime persona (`e2e/support/personas.ts`) — every
    // other spec file's tests run concurrently against the same store under
    // `fullyParallel: true`. Leaving this pending would permanently trip the "one in-flight
    // withdrawal per scope" DB constraint for any later test anywhere in the run that also
    // requests a withdrawal against `vendorOwner`'s store (the exact collision Task 6's
    // ADMIN-015 had to route around with throwaway stores). Resolving it here, rather than
    // rearchitecting the persona/fixture model, is the low-risk, contained fix.
    const [latest] = await e2e.fixtures.listWithdrawalsFor(vendor.userId);
    if (latest) await e2e.fixtures.markWithdrawalPaidNow(latest.id);

    // A renter's balance/bank cannot authorize this store's withdrawal — the scope is
    // server-derived from the vendor's own owned store, never client-supplied.
    const foreignRenter = await e2e.persona("renterDebtor");
    await foreignRenter.page.goto("/vendor/withdrawals");
    await expect(foreignRenter.page).toHaveURL(/\/vendor\/stores\/new$/);

    // Debt gate, on a separate vendor so it doesn't interfere with the flow above.
    const debtVendor = await e2e.persona("vendorNoStore"); // already owns a store from VENDOR-001/002
    const debtStore = await e2e.fixtures.getStoreRouteData(debtVendor.userId);
    await e2e.fixtures.createBankInfo(debtVendor.userId);
    await e2e.fixtures.creditVendorAvailable(debtStore.storeId, 200_000n);
    await e2e.fixtures.createDebtClaim(debtVendor.userId, 20_000n);
    await debtVendor.page.goto("/vendor/withdrawals");
    await expect(debtVendor.page.getByText("Masih ada tagihan tertunggak", { exact: false })).toBeVisible();
    await expect(debtVendor.page.getByRole("button", { name: "Ajukan penarikan", exact: true })).toHaveCount(0);
  });

  test("VENDOR-015 — render vendor promotions and store notifications without cross-store leakage", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const foreignItemId = await e2e.fixtures.createItem({ name: "Promo Foreign Store Item" });
    const foreignItem = await e2e.fixtures.getItemRouteData(foreignItemId);

    // Empty state.
    const fresh = await e2e.persona("vendorNoStore");
    await fresh.page.goto("/vendor/promos");
    await expect(fresh.page.getByRole("heading", { name: "Promo toko" })).toBeVisible();
    await expect(fresh.page.getByText("Tidak ada promo aktif untuk toko ini", { exact: true })).toBeVisible();

    await e2e.fixtures.createPromoCode({ code: `STOREPROMO${Date.now()}`, scope: "store", storeIds: [store.storeId], value: 15n });
    await e2e.fixtures.createPromoCode({ code: `FOREIGNPROMO${Date.now()}`, scope: "store", storeIds: [foreignItem.storeId], value: 25n });

    await vendor.page.goto("/vendor/promos");
    await expect(vendor.page.getByText(/STOREPROMO\d+/)).toBeVisible();
    await expect(vendor.page.getByText(/FOREIGNPROMO\d+/)).toHaveCount(0);

    // Notifications: store-scoped (recipientId = store id, matching the cron jobs' documented
    // recipient convention), with an entity link and cross-store isolation.
    const renter = await e2e.persona("renterReady");
    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Notification Link Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);

    await e2e.fixtures.createNotificationFor({
      recipientId: store.storeId,
      subject: "Pesanan baru menunggu konfirmasi",
      message: "Ada pesanan baru untuk toko Anda.",
      entity: { type: "order_line", id: orderLineId },
    });
    await e2e.fixtures.createNotificationFor({
      recipientId: foreignItem.storeId,
      subject: "Notifikasi Toko Lain",
      message: "Ini tidak boleh terlihat oleh toko lain.",
    });

    await vendor.page.goto("/vendor/notifications");
    await expect(vendor.page.getByText("Pesanan baru menunggu konfirmasi", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("Notifikasi Toko Lain", { exact: true })).toHaveCount(0);
    await expect(vendor.page.getByRole("button", { name: "Tandai dibaca", exact: true }).first()).toBeVisible();

    await vendor.page.getByText("Pesanan baru menunggu konfirmasi", { exact: true }).click();
    await expect(vendor.page).toHaveURL(new RegExp(`/vendor/orders/${orderLineId}$`));

    await vendor.page.goto("/vendor/notifications");
    await expect(vendor.page.getByRole("button", { name: "Tandai dibaca", exact: true })).toHaveCount(0);
  });
});
