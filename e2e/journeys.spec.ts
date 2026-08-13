import { test, expect } from "./fixtures";

const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-05-10T03:00:00.000Z"),
  end: new Date("2030-05-12T03:00:00.000Z"),
};
const START_INPUT = "2030-05-10T10:00";
const END_INPUT = "2030-05-12T10:00";
const HUNDRED_PERCENT_TIER = [
  { minHoursBeforeStart: 168, refundPercent: 100 },
  { minHoursBeforeStart: 24, refundPercent: 50 },
  { minHoursBeforeStart: 0, refundPercent: 0 },
];

/**
 * `ItemGrid` cards render the item name plus city/price/unit text inside ONE `<a>`, so the
 * link's accessible name is that whole concatenation — `exact: true` against just the item
 * name never matches. Same convention `public-catalog.spec.ts`'s local `itemLink` already
 * uses: match the name as a prefix, not the whole accessible name.
 */
function itemLink(page: import("@playwright/test").Page, itemName: string) {
  const escapedName = itemName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.getByRole("link", { name: new RegExp(`^${escapedName}(?:\\s|$)`) });
}

/** Same hydration-race-safe helper every other Task's spec file already owns locally. */
async function fillDateTimeLocalFields(page: import("@playwright/test").Page, fields: [label: string, value: string][]): Promise<void> {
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

test.describe("Task 7 — Cross-feature journeys", () => {
  test("Journey A — new renter registers, discovers, and pays for the same item end to end", async ({ e2e, page }) => {
    // "Camera" alone is too generic to search for reliably here — dozens of OTHER concurrently
    // running tests' items share that word (the suite's own naming convention), and Postgres's
    // trigram fallback (`postgres-provider.ts`) can rank/return them alongside or ahead of this
    // journey's own item under full-suite load (Task 7 hardening finding, also fixed in
    // PUBLIC-002). A unique token keeps this a real keyword-search step without the collision.
    const searchToken = `JourneyA${Math.random().toString(36).slice(2, 8)}`;
    const itemId = await e2e.fixtures.createItem({
      name: `${searchToken} Camera`,
      rentalPriceTier: TIER,
      quantity: 3,
    });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const promoId = await e2e.fixtures.createPromoCode({ type: "percent", value: 10n });
    const promo = await e2e.fixtures.getPromoCodeData(promoId);

    // AUTH-004 — real registration, not a seeded persona.
    const email = `${e2e.namespace}@renthub-e2e.local`;
    await page.goto("/sign-up");
    await page.getByLabel("Nama lengkap").fill("Journey A Renter");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("JourneyAPass123");
    await page.getByRole("button", { name: "Daftar", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/[^/]+\/$/, { timeout: 10_000 });
    await expect(page.getByRole("link", { name: "Akun", exact: true })).toBeVisible();
    const userId = await e2e.fixtures.findUserIdByEmail(email);

    // PUBLIC-002 — discover the item through header search, not a direct URL. Right after the
    // real sign-up flow's client-side `router.push` + `router.refresh()`, the header can take
    // a beat to settle — retry the submit rather than assume the first Enter always lands.
    await expect(async () => {
      await page.getByPlaceholder("Cari barang untuk disewa...").fill(searchToken);
      await page.getByPlaceholder("Cari barang untuk disewa...").press("Enter");
      await expect(page).toHaveURL(/\/search\?q=/, { timeout: 5_000 });
    }).toPass({ timeout: 15_000 });
    await expect(itemLink(page, item.itemName)).toBeVisible();
    await itemLink(page, item.itemName).click();
    await expect(page).toHaveURL(new RegExp(`/items/${item.itemSlug}$`));

    // PUBLIC-008/PUBLIC-009 — a fresh, addressless account hits the address gate first.
    await expect(page.getByText("Tambahkan alamat pengiriman dulu sebelum menyewa.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Kelola alamat", exact: true }).click();
    await expect(page).toHaveURL(/\/account\/addresses$/);

    // ACCOUNT-005 — add the address that unblocks renting.
    await page.getByLabel("Label").fill("Rumah Journey A");
    await page.getByLabel("Alamat lengkap").fill("Jl. Journey No. 1");
    await page.getByLabel("Kota").fill("Surabaya");
    await page.getByLabel("Provinsi").fill("Jawa Timur");
    await page.getByLabel("Kode pos").fill("60111");
    await page.getByRole("button", { name: "Tambah alamat", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Alamat berhasil ditambahkan." })).toBeVisible();

    // Back to the SAME item, now rentable.
    await page.goto(`/items/${item.itemSlug}`);
    await fillDateTimeLocalFields(page, [
      ["Mulai sewa", START_INPUT],
      ["Selesai sewa", END_INPUT],
    ]);
    const addButton = page.getByRole("button", { name: "Tambah ke keranjang", exact: true });
    await expect(addButton).toBeEnabled();
    await addButton.click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Ditambahkan ke keranjang." })).toBeVisible();
    await expect(page).toHaveURL(/\/cart$/);
    await e2e.fixtures.trackActiveCartForUser(userId);

    // CART-005 — apply the SAME promo before checkout.
    await page.getByLabel("Kode promo").fill(promo.code);
    await page.getByRole("button", { name: "Pakai", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Promo diterapkan" })).toBeVisible();
    await expect(page.getByText("Diskon promo", { exact: true })).toBeVisible();

    // CHECKOUT-001/002 — the discount from the cart survives into the order review and total.
    await page.getByRole("button", { name: "Lanjut ke checkout", exact: true }).click();
    await expect(page).toHaveURL(/\/checkout$/);
    await expect(page.getByText("Diskon promo", { exact: true })).toBeVisible();
    const placeOrder = page.getByRole("button", { name: "Buat pesanan", exact: true });
    await expect(placeOrder).toBeEnabled();
    await placeOrder.click();
    await expect(page).toHaveURL(/\/checkout\/[^/]+\/payment$/, { timeout: 10_000 });
    const orderId = /\/checkout\/([^/]+)\/payment/.exec(page.url())?.[1];
    if (!orderId) throw new Error("Could not resolve the created order id from the payment URL.");
    e2e.fixtures.trackOrder(orderId);
    const intent = await e2e.fixtures.getPaymentIntentForOrder(orderId);

    // CHECKOUT-003 — the SAME order, paid through the real dev simulator seam.
    const simulator = await page.context().newPage();
    try {
      await simulator.goto("/dev/payment-simulator");
      await simulator.getByLabel("Payment intent ID").fill(intent.id);
      await simulator.getByRole("button", { name: "Simulasikan pembayaran berhasil", exact: true }).click();
      await expect(simulator.locator("pre")).toContainText("captured");
    } finally {
      await simulator.close();
    }

    // ORDER-001 — the SAME renter, item, and order converge on the order detail page.
    await expect(page).toHaveURL(new RegExp(`/orders/${orderId}$`), { timeout: 12_000 });
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Pembayaran diterima." })).toBeVisible();
    await expect(page.getByText(item.itemName, { exact: true })).toBeVisible();
  });

  test("Journey B — a fully verified user becomes a vendor and the published item becomes publicly rentable", async ({ e2e, page }) => {
    // A wholly independent throwaway user, never a shared persona: `renterAddressless`
    // (the obvious "not yet verified" candidate) already gets its email/phone/KYC verified
    // by ACCOUNT-002/003/004 in `order-account.spec.ts` within the SAME suite run, and
    // `VENDOR-001` in `vendor.spec.ts` separately depends on that SAME persona still being
    // UNVERIFIED to prove the rejection gate. Reusing it here would race with — and
    // potentially permanently break — that other file's test. (Sweep finding, out of this
    // session's scope to restructure: see the final summary.)
    const admin = await e2e.persona("admin");
    const email = `${e2e.namespace}@renthub-e2e.local`;

    await page.goto("/sign-up");
    await page.getByLabel("Nama lengkap").fill("Journey B Vendor");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("JourneyBPass123");
    await page.getByRole("button", { name: "Daftar", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/[^/]+\/$/, { timeout: 10_000 });
    const userId = await e2e.fixtures.findUserIdByEmail(email);

    // Store creation is rejected before verification — the same gate VENDOR-001 checks,
    // now proven on the exact user this journey carries through to a live store.
    await page.goto("/vendor/stores/new");
    await page.getByLabel("Nama toko").fill("Journey B Store");
    await page.getByLabel("Kota").fill("Yogyakarta");
    await page.getByLabel("Provinsi").fill("DI Yogyakarta");
    await page.getByRole("button", { name: "Buat toko", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Selesaikan verifikasi identitas terlebih dahulu" })).toBeVisible();
    await expect(page).toHaveURL(/\/vendor\/stores\/new$/);

    // ACCOUNT-002 — email.
    await page.goto("/account/verify-email");
    await page.getByRole("button", { name: "Kirim link verifikasi", exact: true }).click();
    await page.getByRole("button", { name: "Klik untuk verifikasi", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Email berhasil diverifikasi." })).toBeVisible();

    // ACCOUNT-003 — phone.
    await page.goto("/account/verify-phone");
    await page.getByLabel("Nomor telepon").fill("081234567891");
    await page.getByRole("button", { name: "Kirim kode OTP", exact: true }).click();
    const otp = page.locator("strong.font-mono");
    const otpCode = (await otp.textContent())?.trim();
    if (!otpCode) throw new Error("Dev OTP code was not rendered.");
    await page.getByLabel("Kode OTP (6 digit)").fill(otpCode);
    await page.getByRole("button", { name: "Verifikasi", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Nomor telepon berhasil diverifikasi." })).toBeVisible();

    // ACCOUNT-004 — KYC, approved by the real admin persona.
    await page.goto("/account/verify-identity");
    await page.getByRole("radio", { name: "KTP", exact: true }).click();
    await page.getByLabel("Nomor identitas").fill("3271010101990002");
    await page.getByLabel("Nama lengkap sesuai dokumen").fill("Journey B Vendor");
    await page.getByLabel("URL foto/scan dokumen").fill("https://example.test/e2e/journey-b-ktp.jpg");
    await page.getByRole("button", { name: "Ajukan verifikasi", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "menunggu review admin" })).toBeVisible();

    const [kycRow] = await e2e.fixtures.listPendingKycFor(userId);
    await e2e.fixtures.reviewKycAsAdmin(kycRow.id, admin.userId, { approve: true, note: "Journey B approval" });

    // VENDOR-002 — store creation now succeeds, only after all three prerequisites landed.
    await page.goto("/vendor/stores/new");
    await page.getByLabel("Nama toko").fill("Journey B Store");
    await page.getByLabel("Kota").fill("Yogyakarta");
    await page.getByLabel("Provinsi").fill("DI Yogyakarta");
    await page.getByPlaceholder("Latitude").fill("-7.797");
    await page.getByPlaceholder("Longitude").fill("110.370");
    await page.getByRole("button", { name: "Buat toko", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Toko berhasil dibuat." })).toBeVisible();
    await expect(page).toHaveURL(/\/vendor\/dashboard$/);
    const storeRoute = await e2e.fixtures.getStoreRouteData(userId);
    // Created via the real UI, not a fixture that self-tracks — without this, cleanup deletes
    // the fresh `user` row before the store that still references it as owner (FK violation).
    e2e.fixtures.trackStore(storeRoute.storeId);

    // VENDOR-004/005 — the item wizard, on the store just created.
    const taxo = await e2e.fixtures.createTaxonomy();
    await page.goto("/vendor/items/new");
    await page.getByLabel("Nama item").fill("Journey B Camera");
    await page.getByLabel("Kategori", { exact: true }).selectOption({ label: taxo.categoryName });
    await page.getByLabel("Sub-kategori").selectOption({ label: taxo.subcategoryName });
    await page.getByLabel("Satuan").selectOption({ label: taxo.unitName });
    await page.getByLabel("Kebijakan pembatalan").selectOption({ label: taxo.policyName });
    await page.getByRole("button", { name: "Lanjut ke gambar", exact: true }).click();
    await expect(page.getByText("2. Gambar Item", { exact: true })).toBeVisible();

    // The draft row already exists after step 1 — not yet visible anywhere public, the
    // journey's own "only after prerequisites" check.
    const itemId = await e2e.fixtures.findItemIdByName(storeRoute.storeId, "Journey B Camera");
    const draftRoute = await e2e.fixtures.getItemRouteData(itemId);
    const draftCategoryPage = await page.context().newPage();
    await draftCategoryPage.goto(`/categories/${draftRoute.categorySlug}`);
    await expect(draftCategoryPage.getByText("Journey B Camera", { exact: true })).toHaveCount(0);
    await draftCategoryPage.close();

    await page.getByPlaceholder("https://...").fill("https://example.test/e2e/journey-b-camera.jpg");
    await page.getByRole("button", { name: "Tambah", exact: true }).click();
    await expect(page.getByText("3. Tarif Sewa", { exact: true })).toBeVisible();

    await page.getByLabel("Durasi minimum (jam)").fill("24");
    await page.getByLabel("Harga per satuan (Rp)").fill("150000");
    await page.getByRole("button", { name: "Tambah tarif", exact: true }).click();
    await expect(page.getByText("4. Publikasikan", { exact: true })).toBeVisible();

    const publishButton = page.getByRole("button", { name: "Publikasikan item", exact: true });
    await expect(publishButton).toBeEnabled();
    await publishButton.click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Item berhasil dipublikasikan." })).toBeVisible();

    const itemRoute = await e2e.fixtures.getItemRouteData(itemId);

    // PUBLIC-006/007/008 — the SAME item is now visible on every public catalog surface.
    await page.goto(`/categories/${itemRoute.categorySlug}`);
    await expect(page.getByText("Journey B Camera", { exact: true })).toBeVisible();
    await page.goto(`/stores/${storeRoute.storeSlug}`);
    await expect(page.getByText("Journey B Camera", { exact: true })).toBeVisible();
    await page.goto(`/items/${itemRoute.itemSlug}`);
    await expect(page.getByRole("heading", { name: "Journey B Camera" })).toBeVisible();
  });

  test("Journey C — a real mock payment carries one order through vendor fulfillment to renter completion", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Journey C Camera", rentalPriceTier: TIER });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const intent = await e2e.fixtures.getPaymentIntentForOrder(checkout.orderId);

    // CHECKOUT-003 — the real browser payment path is the entry point, not a fixture shortcut.
    await renter.page.goto(`/checkout/${checkout.orderId}/payment`);
    const simulator = await renter.context.newPage();
    try {
      await simulator.goto("/dev/payment-simulator");
      await simulator.getByLabel("Payment intent ID").fill(intent.id);
      await simulator.getByRole("button", { name: "Simulasikan pembayaran berhasil", exact: true }).click();
      await expect(simulator.locator("pre")).toContainText("captured");
    } finally {
      await simulator.close();
    }
    await expect(renter.page).toHaveURL(new RegExp(`/orders/${checkout.orderId}$`), { timeout: 12_000 });

    // VENDOR-009 — the SAME line now sits in the vendor's incoming queue.
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);
    await vendor.page.goto("/vendor/orders");
    await expect(vendor.page.getByText(/Journey C Camera × 1/)).toBeVisible();
    await vendor.page.goto(`/vendor/orders/${orderLineId}`);

    // VENDOR-010 — confirm; the courier action replaces the confirm/decline controls.
    await vendor.page.getByRole("button", { name: "Konfirmasi", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Pesanan dikonfirmasi." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Konfirmasi", exact: true })).toHaveCount(0);
    await expect(vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true })).toBeVisible();

    // VENDOR-011 — dispatch, then inspect/finish. Illegal actions disappear at each step.
    await vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item dikirim ke kurir." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Kirim via kurir", exact: true })).toHaveCount(0);
    await expect(vendor.page.getByText("Pelacakan pengiriman", { exact: true })).toBeVisible();

    await e2e.fixtures.markOrderLineRenting(orderLineId);
    await vendor.page.reload();
    await vendor.page.getByRole("button", { name: "Periksa & selesaikan", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Item diperiksa, jendela sengketa dibuka." })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Periksa & selesaikan", exact: true })).toHaveCount(0);

    // ORDER-001 — the SAME renter/order/item converge on a returned order with shipment history.
    await renter.page.goto(`/orders/${checkout.orderId}`);
    await expect(renter.page.getByText(item.itemName, { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Sudah dikembalikan", { exact: true }).first()).toBeVisible();
  });

  test("Journey D — the cancellation preview total is exactly what lands in the platform balance", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.zeroOutRenterBalance(renter.userId);

    const itemId = await e2e.fixtures.createItem({
      name: "Journey D Camera",
      deposit: 20_000n,
      rentalPriceTier: TIER,
      cancellationPolicyTiers: HUNDRED_PERCENT_TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    // ORDER-002 — preview, capture the exact displayed refund total.
    await renter.page.goto(`/orders/${checkout.orderId}`);
    await renter.page.getByRole("button", { name: "Batalkan", exact: true }).click();
    await expect(renter.page.getByText("Total dikembalikan", { exact: true })).toBeVisible();
    const totalText = await renter.page
      .getByText("Total dikembalikan", { exact: true })
      .locator("..")
      .locator("span")
      .last()
      .textContent();
    if (!totalText) throw new Error("Could not read the cancellation preview's total.");

    const confirmButton = renter.page.getByRole("button", { name: "Ya, batalkan", exact: true });
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "dikembalikan ke Saldo Platform" })).toBeVisible();

    // ACCOUNT-007 — the SAME number, not just "some credit happened".
    await renter.page.goto("/account/balance");
    await expect(renter.page.getByText(new RegExp(`^${totalText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)).first()).toBeVisible();
  });

  test("Journey F — a renter-opened dispute reaches admin settlement and reflects back to the renter", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const admin = await e2e.persona("admin");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Journey F Camera",
      deposit: 100_000n,
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const advance = await e2e.fixtures.advanceOrderLine({
      orderId: checkout.orderId,
      paymentIntentId: checkout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "returned",
    });

    // ORDER-008 (open + message half, without withdrawing this time).
    await renter.page.goto(`/orders/${checkout.orderId}`);
    await renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true }).click();
    await renter.page.getByPlaceholder("Jelaskan masalahnya (minimal 10 karakter)").fill("Lensa tergores parah saat dikembalikan.");
    await renter.page.getByPlaceholder("Nilai klaim dalam rupiah (opsional)").fill("100000");
    await renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "Sengketa diajukan." })).toBeVisible();

    // VENDOR-013 — the vendor sees and responds to the SAME dispute.
    await vendor.page.goto(`/vendor/orders/${advance.orderLineId}`);
    await expect(vendor.page.getByText("Lensa tergores parah saat dikembalikan.", { exact: true })).toBeVisible();
    await vendor.page.getByPlaceholder("Tulis pesan untuk pihak lain dan admin").fill("Sudah kami periksa, goresannya memang parah.");
    await vendor.page.getByRole("button", { name: "Kirim pesan", exact: true }).click();
    await expect(vendor.page.getByText("Sudah kami periksa, goresannya memang parah.", { exact: true })).toBeVisible();

    // ADMIN-013 — admin resolves the SAME dispute, deposit fully covers the award (no shortfall).
    await admin.page.goto("/admin/disputes?state=open");
    await admin.page.getByText("Journey F Camera", { exact: true }).click();
    await expect(admin.page).toHaveURL(/\/admin\/disputes\/[a-zA-Z0-9-]+$/);

    await admin.page.getByLabel("Ganti rugi ke vendor (dari deposit)").fill("100000");
    await admin.page.getByLabel("Catatan").fill("Bukti cukup, deposit menutupi penuh klaim.");
    await admin.page.getByRole("button", { name: "Lihat perhitungan", exact: true }).click();
    const resolveButton = admin.page.getByRole("button", { name: "Selesaikan dispute", exact: true });
    await expect(resolveButton).toBeEnabled();
    await resolveButton.click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Dispute diselesaikan." })).toBeVisible();

    // ADMIN-014 — the SAME dispute's settlement shows up in the deposit ledger, linking back
    // to its order.
    await admin.page.goto(`/admin/deposits?orderId=${checkout.orderId}`);
    await expect(admin.page.getByText("Journey F Camera", { exact: true })).toBeVisible();
    await expect(admin.page.getByText(/Ke vendor: Rp\s?100\.000/)).toBeVisible();
    await admin.page.getByText("Journey F Camera", { exact: true }).click();
    await expect(admin.page).toHaveURL(new RegExp(`/admin/orders/${checkout.orderId}$`));

    // ORDER-009 — the SAME dispute's resolution, from the renter's own order detail.
    await renter.page.goto(`/orders/${checkout.orderId}`);
    await expect(renter.page.getByText("Rincian pembagian deposit", { exact: true })).toBeVisible();
    await expect(renter.page.getByText(/Ke pemilik barang: Rp\s?100\.000/)).toBeVisible();
    await expect(renter.page.getByText("Catatan admin: Bukti cukup, deposit menutupi penuh klaim.", { exact: true })).toBeVisible();
  });

  test("Journey G — a vendor withdrawal reaches admin processing and the vendor sees the final state", async ({ e2e, page }) => {
    const admin = await e2e.persona("admin");
    // A wholly independent, freshly signed-up vendor — not `vendorOwner` (same "one in-flight
    // withdrawal per scope" isolation VENDOR-014/ADMIN-015 already established; see the Task 7
    // hardening note on VENDOR-014). Verification is driven through fixtures rather than the
    // UI here — Journey B already proves that exact UI chain end to end, so re-walking it
    // would only duplicate coverage instead of adding it; this journey's own job is the
    // withdrawal → admin processing → vendor-history loop.
    const email = `${e2e.namespace}@renthub-e2e.local`;
    await page.goto("/sign-up");
    await page.getByLabel("Nama lengkap").fill("Journey G Vendor");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("JourneyGPass123");
    await page.getByRole("button", { name: "Daftar", exact: true }).click();
    await expect(page).toHaveURL(/^http:\/\/[^/]+\/$/, { timeout: 10_000 });
    const userId = await e2e.fixtures.findUserIdByEmail(email);

    const emailToken = await e2e.fixtures.requestEmailVerificationFor(userId);
    await e2e.fixtures.verifyEmailWithToken(emailToken.token);
    const otp = await e2e.fixtures.requestPhoneOtpFor(userId, "081234567892");
    await e2e.fixtures.verifyPhoneWithOtp(userId, otp.otpCode);
    const kyc = await e2e.fixtures.submitKycFor(userId, {
      type: "ktp",
      number: "3271010101990003",
      fullName: "Journey G Vendor",
      documentUrl: "https://example.test/e2e/journey-g-ktp.jpg",
    });
    await e2e.fixtures.reviewKycAsAdmin(kyc.kycRequestId, admin.userId, { approve: true, note: "Journey G approval" });

    // VENDOR-002 — real store creation, on the real freshly verified session.
    await page.goto("/vendor/stores/new");
    await page.getByLabel("Nama toko").fill("Journey G Store");
    await page.getByLabel("Kota").fill("Semarang");
    await page.getByLabel("Provinsi").fill("Jawa Tengah");
    await page.getByRole("button", { name: "Buat toko", exact: true }).click();
    await expect(page).toHaveURL(/\/vendor\/dashboard$/);
    const storeRoute = await e2e.fixtures.getStoreRouteData(userId);
    // Created via the real UI, not a fixture that self-tracks — without this, cleanup deletes
    // the fresh `user` row before the store that still references it as owner (FK violation).
    e2e.fixtures.trackStore(storeRoute.storeId);
    await e2e.fixtures.createItemInStore(storeRoute.storeId, { name: "Journey G Camera", rentalPriceTier: TIER });
    await e2e.fixtures.creditVendorAvailable(storeRoute.storeId, 300_000n);
    const bankInfoId = await e2e.fixtures.createBankInfo(userId);

    // VENDOR-014 — real UI withdrawal request.
    await page.goto("/vendor/withdrawals");
    await page.getByPlaceholder("100000").fill("250000");
    await page.locator("select").selectOption(bankInfoId);
    await page.getByRole("button", { name: "Ajukan penarikan", exact: true }).click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "diajukan." })).toBeVisible();
    await expect(page.getByText("Menunggu diproses", { exact: true })).toBeVisible();

    // ADMIN-015 — the SAME withdrawal, processed through the real admin UI (confirm() accepted).
    await admin.page.goto("/admin/withdrawals?state=pending");
    const card = admin.page.getByText(/Rp\s?250\.000/).locator("../../..");
    await expect(card).toBeVisible();
    admin.page.once("dialog", (dialog) => dialog.accept());
    await card.getByRole("button", { name: "Tandai lunas", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Penarikan ditandai lunas." })).toBeVisible();

    // Back to the vendor's own history — the loop closes with the real final state seen by
    // the real vendor session, not a fixture-level assumption.
    await page.reload();
    await expect(page.getByText("Sudah ditransfer", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Ajukan penarikan", exact: true })).toBeVisible();
  });
});
