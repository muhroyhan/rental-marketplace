import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

const PERIOD = {
  start: new Date("2030-01-20T03:00:00.000Z"),
  end: new Date("2030-01-22T03:00:00.000Z"),
};
const START_INPUT = "2030-01-20T10:00";
const END_INPUT = "2030-01-22T10:00";
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };

function itemLink(page: Page, itemName: string) {
  return page.getByRole("link", { name: itemName, exact: true });
}

function priceBreakdown(page: Page) {
  return page.locator("dl").filter({ hasText: "Total bayar" });
}

function paymentOrderId(page: Page): string {
  const match = new URL(page.url()).pathname.match(/^\/checkout\/([^/]+)\/payment$/);
  if (!match) throw new Error(`Expected a payment URL, received ${page.url()}`);
  return match[1];
}

/**
 * `next dev` compiles each route on first hit, so the very first navigation to a
 * client-heavy route (like `/items/[slug]`) can serve interactable HTML before React has
 * finished hydrating the controlled date inputs. A `.fill()` that lands in that window is
 * silently overwritten once hydration commits the input's initial controlled value — and under
 * worker contention that reconciliation can land late enough to also erase a field filled
 * *after* it, so a single field's own read-back settling is not sufficient. Retrying every
 * fill in the sequence together, re-checking all of them each attempt, rides out the race
 * without weakening any final assertion: this only re-fills already-correct-looking fields
 * when a later one reveals hydration hadn't actually settled yet.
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

async function fillDateTimeLocal(page: Page, label: string, value: string): Promise<void> {
  await fillDateTimeLocalFields(page, [[label, value]]);
}

async function setRentalPeriod(page: Page): Promise<void> {
  await fillDateTimeLocalFields(page, [
    ["Mulai sewa", START_INPUT],
    ["Selesai sewa", END_INPUT],
  ]);
  await expect(page.getByText(/Tersedia \d+ unit untuk periode ini/)).toBeVisible();
}

test.describe.configure({ mode: "serial" });

test.describe("Task 3 — Cart + Checkout", () => {
  test("CART-001 — add an available item to the cart and show its calculated breakdown", async ({
    e2e,
  }) => {
    const itemId = await e2e.fixtures.createItem({
      name: "Cart Ready Camera",
      quantity: 3,
      deposit: 25_000n,
      rentalPriceTier: TIER,
    });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const renter = await e2e.persona("renterReady");

    await renter.page.goto(`/items/${item.itemSlug}`);
    await setRentalPeriod(renter.page);
    const addButton = renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true });
    await expect(addButton).toBeEnabled();
    await addButton.click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Ditambahkan ke keranjang.");
    await expect(renter.page).toHaveURL(/\/cart$/);
    await e2e.fixtures.trackActiveCartForUser(renter.userId);

    await expect(itemLink(renter.page, item.itemName)).toBeVisible();
    await expect(itemLink(renter.page, item.storeName)).toBeVisible();
    await expect(renter.page.getByText("Sewa Rp 200.000", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Deposit Rp 25.000", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Subtotal sewa", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Biaya layanan (5%)", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Ongkos kirim", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Deposit (dikembalikan)", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Total bayar", { exact: true })).toBeVisible();
  });

  test("CART-002 — block invalid, sold-out, and over-quantity rental submissions", async ({ e2e }) => {
    const invalidItemId = await e2e.fixtures.createItem({ name: "Invalid Period Camera", quantity: 2, rentalPriceTier: TIER });
    const soldOutItemId = await e2e.fixtures.createItem({ name: "Sold Out Camera", quantity: 0, rentalPriceTier: TIER });
    const limitedItemId = await e2e.fixtures.createItem({ name: "Limited Camera", quantity: 2, rentalPriceTier: TIER });
    const invalidItem = await e2e.fixtures.getItemRouteData(invalidItemId);
    const soldOutItem = await e2e.fixtures.getItemRouteData(soldOutItemId);
    const limitedItem = await e2e.fixtures.getItemRouteData(limitedItemId);
    const renter = await e2e.persona("renterReady");

    await renter.page.goto(`/items/${invalidItem.itemSlug}`);
    await fillDateTimeLocal(renter.page, "Mulai sewa", START_INPUT);
    await expect(renter.page.getByText("Waktu selesai harus setelah waktu mulai.", { exact: true })).toBeVisible();
    // Re-verify "Mulai sewa" alongside "Selesai sewa" here too — filling the second field can
    // still land in the hydration-settle window that resets the first (see fillDateTimeLocalFields).
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa", START_INPUT],
      ["Selesai sewa", START_INPUT],
    ]);
    await expect(renter.page.getByText("Waktu selesai harus setelah waktu mulai.", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true })).toBeDisabled();

    await renter.page.goto(`/items/${soldOutItem.itemSlug}`);
    await expect(renter.page.getByText("Stok habis untuk periode ini", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Stok habis", exact: true })).toBeDisabled();

    await renter.page.goto(`/items/${limitedItem.itemSlug}`);
    await setRentalPeriod(renter.page);
    const quantity = renter.page.getByLabel("Jumlah unit");
    await quantity.fill("3");
    await expect(renter.page.getByRole("button", { name: "Maksimal 2 unit", exact: true })).toBeDisabled();
    await quantity.fill("0");
    await expect(quantity).toHaveValue("1");
    await quantity.fill("2");
    await expect(renter.page.getByText("Alamat pengiriman", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true })).toBeEnabled();
  });

  test("CART-003 — update quantities, remove lines, and reach the empty cart state", async ({ e2e }) => {
    const firstItemId = await e2e.fixtures.createItem({ name: "Cart Quantity Camera", quantity: 3, rentalPriceTier: TIER });
    const secondItemId = await e2e.fixtures.createItem({ name: "Cart Remove Tripod", quantity: 2, rentalPriceTier: TIER });
    const firstItem = await e2e.fixtures.getItemRouteData(firstItemId);
    const secondItem = await e2e.fixtures.getItemRouteData(secondItemId);
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: firstItemId, period: PERIOD });
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: secondItemId, period: PERIOD });

    await renter.page.goto("/cart");
    // `renterReady` is a shared, suite-lifetime persona other concurrently running tests also
    // add cart lines to (Task 7 hardening finding — the DOM order `.first()` previously relied
    // on isn't stable under that concurrency). Scope every control to THIS test's own named
    // card instead of position, matching the "scoped by unique name only" resilience pattern
    // already established elsewhere in this suite (e.g. VENDOR-003's attention-queue check).
    const firstCard = renter.page.locator("[data-slot=card]", { hasText: firstItem.itemName });
    const secondCard = renter.page.locator("[data-slot=card]", { hasText: secondItem.itemName });
    await expect(itemLink(renter.page, firstItem.itemName)).toBeVisible();
    await expect(itemLink(renter.page, secondItem.itemName)).toBeVisible();
    await expect(firstCard.getByRole("button", { name: "Kurangi jumlah", exact: true })).toBeDisabled();
    await firstCard.getByRole("button", { name: "Tambah jumlah", exact: true }).click();
    await expect(firstCard.getByRole("button", { name: "Kurangi jumlah", exact: true })).toBeEnabled();
    await expect(priceBreakdown(renter.page).getByText("Total bayar", { exact: true })).toBeVisible();
    await firstCard.getByRole("button", { name: "Kurangi jumlah", exact: true }).click();
    await expect(firstCard.getByRole("button", { name: "Kurangi jumlah", exact: true })).toBeDisabled();

    await firstCard.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(itemLink(renter.page, firstItem.itemName)).toHaveCount(0);
    await secondCard.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(itemLink(renter.page, secondItem.itemName)).toHaveCount(0);
    await expect(renter.page.getByText("Keranjang kosong", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Mulai cari barang", exact: true })).toBeVisible();
  });

  test("CART-004 — explain combined delivery and capacity-driven delivery splits", async ({ e2e }) => {
    const firstItemId = await e2e.fixtures.createItem({ name: "Combined Camera", weightKg: 5, quantity: 3, rentalPriceTier: TIER });
    const firstItem = await e2e.fixtures.getItemRouteData(firstItemId);
    const secondItemId = await e2e.fixtures.createItemInStore(firstItem.storeId, {
      name: "Combined Lens",
      weightKg: 5,
      quantity: 3,
      rentalPriceTier: TIER,
    });
    const thirdItemId = await e2e.fixtures.createItemInStore(firstItem.storeId, {
      name: "Capacity Split Light",
      weightKg: 15,
      quantity: 3,
      rentalPriceTier: TIER,
    });
    const thirdItem = await e2e.fixtures.getItemRouteData(thirdItemId);
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: firstItemId, period: PERIOD, fleetId: "motor" });
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: secondItemId, period: PERIOD, fleetId: "motor" });

    await renter.page.goto("/cart");
    await expect(renter.page.getByText("Pengiriman gabungan (2 item)", { exact: true })).toBeVisible();
    // `Intl.NumberFormat("id-ID", { style: "currency" })` separates "Rp" from the digits with
    // a non-breaking space, not U+0020 — `\s` matches either, a literal space only matches one.
    await expect(renter.page.getByText(/Ke E2E Home · Ongkir Rp\s15\.000/)).toBeVisible();

    await renter.page.goto(`/items/${thirdItem.itemSlug}`);
    await setRentalPeriod(renter.page);
    await renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true }).click();
    // Adding this line also fires a separate "Ditambahkan ke keranjang." success toast, so
    // scope to the one that explains why it wasn't combined instead of the whole toast list.
    await expect(
      renter.page.locator("[data-sonner-toast]").filter({ hasText: "total berat melebihi kapasitas kurir" }),
    ).toBeVisible();
    await expect(renter.page).toHaveURL(/\/cart$/);
    await expect(itemLink(renter.page, thirdItem.itemName)).toBeVisible();
    await expect(renter.page.getByText("Pengiriman gabungan (2 item)", { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Ongkos kirim", { exact: true })).toBeVisible();
  });

  test("CART-005 — apply and remove a valid promotion", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Promo Camera", rentalPriceTier: TIER });
    const promoId = await e2e.fixtures.createPromoCode({ type: "percent", value: 20n });
    const promo = await e2e.fixtures.getPromoCodeData(promoId);
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });

    await renter.page.goto("/cart");
    const total = priceBreakdown(renter.page).locator("dd").last();
    const undiscountedTotal = await total.textContent();
    await renter.page.getByLabel("Kode promo").fill(promo.code.toLowerCase());
    await renter.page.getByRole("button", { name: "Pakai", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Promo diterapkan");
    await expect(renter.page.getByText(promo.code, { exact: true })).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Diskon promo", { exact: true })).toBeVisible();
    await expect(total).not.toHaveText(undiscountedTotal ?? "");
    await renter.page.getByRole("button", { name: "Lepas", exact: true }).click();
    await expect(renter.page.getByLabel("Kode promo")).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Diskon promo", { exact: true })).toHaveCount(0);
    await expect(total).toHaveText(undiscountedTotal ?? "");
  });

  test("CART-006 — surface rejected and stale promotions without losing the cart", async ({ e2e }) => {
    const eligibleItemId = await e2e.fixtures.createItem({ name: "Promo Eligibility Camera", rentalPriceTier: TIER });
    const unrelatedItemId = await e2e.fixtures.createItem({ name: "Promo Other Store Camera", rentalPriceTier: TIER });
    const eligibleItem = await e2e.fixtures.getItemRouteData(eligibleItemId);
    const unrelatedItem = await e2e.fixtures.getItemRouteData(unrelatedItemId);
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: eligibleItemId, period: PERIOD });

    const disabled = await e2e.fixtures.createPromoCode({ status: "disabled" });
    const scheduled = await e2e.fixtures.createPromoCode({ status: "scheduled", startsAt: new Date("2035-01-01T00:00:00.000Z") });
    const expired = await e2e.fixtures.createPromoCode({ endsAt: new Date("2000-01-01T00:00:00.000Z") });
    const belowMinimum = await e2e.fixtures.createPromoCode({ minTransaction: 9_999_999n });
    const ineligible = await e2e.fixtures.createPromoCode({ scope: "store", storeIds: [unrelatedItem.storeId] });
    const quotaExhausted = await e2e.fixtures.createPromoCode({ quota: 1 });
    const perUserExhausted = await e2e.fixtures.createPromoCode({ perUserLimit: 1 });
    await e2e.fixtures.createPromoUsage({ promoCodeId: quotaExhausted, userId: renter.userId });
    await e2e.fixtures.createPromoUsage({ promoCodeId: perUserExhausted, userId: renter.userId });
    const stale = await e2e.fixtures.createPromoCode();

    const rejections = await Promise.all([
      disabled,
      scheduled,
      expired,
      belowMinimum,
      ineligible,
      quotaExhausted,
      perUserExhausted,
    ].map((promoCodeId) => e2e.fixtures.getPromoCodeData(promoCodeId)));
    const stalePromo = await e2e.fixtures.getPromoCodeData(stale);
    const messages = [
      "Kode promo tidak aktif.",
      "Kode promo belum berlaku.",
      "Kode promo sudah kedaluwarsa.",
      "Nilai transaksi belum memenuhi minimum promo.",
      "Tidak ada item di keranjang yang memenuhi syarat promo ini.",
      "Kuota promo sudah habis.",
      "Anda sudah mencapai batas pemakaian promo ini.",
    ];

    await renter.page.goto("/cart");
    await expect(renter.page.getByRole("button", { name: "Pakai", exact: true })).toBeDisabled();
    for (const [index, promo] of rejections.entries()) {
      await renter.page.getByLabel("Kode promo").fill(promo.code);
      await renter.page.getByRole("button", { name: "Pakai", exact: true }).click();
      // Rejections earlier in the loop are still visible/animating out of Sonner's stack;
      // give the new toast a moment to settle so `.last()` reliably targets this attempt's
      // toast instead of a still-present older one.
      await renter.page.waitForTimeout(500);
      await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText(messages[index]);
      await expect(itemLink(renter.page, eligibleItem.itemName)).toBeVisible();
    }

    await renter.page.getByLabel("Kode promo").fill(stalePromo.code);
    await renter.page.getByRole("button", { name: "Pakai", exact: true }).click();
    await expect(renter.page.getByText(stalePromo.code, { exact: true })).toBeVisible();
    await e2e.fixtures.setPromoEndsAt(stale, new Date("2000-01-01T00:00:00.000Z"));
    await renter.page.getByRole("button", { name: "Lanjut ke checkout", exact: true }).click();
    await expect(renter.page).toHaveURL(/\/checkout$/);
    await expect(renter.page.getByText(/Promo tidak lagi berlaku untuk keranjang ini \(expired\)/)).toBeVisible();
    await expect(priceBreakdown(renter.page).getByText("Diskon promo", { exact: true })).toHaveCount(0);
    await renter.page.goto("/cart");
    await expect(itemLink(renter.page, eligibleItem.itemName)).toBeVisible();
  });

  test("CHECKOUT-001 — review totals, balance funding, and the debt notice", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Checkout Totals Camera", deposit: 30_000n, rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });

    await renter.page.goto("/checkout");
    for (const label of ["Subtotal sewa", "Biaya layanan (5%)", "Ongkos kirim", "Deposit (dikembalikan)", "Total bayar"]) {
      await expect(priceBreakdown(renter.page).getByText(label, { exact: true })).toBeVisible();
    }
    await expect(renter.page.getByText("Gateway pembayaran", { exact: true })).toBeVisible();

    await e2e.fixtures.creditBalance(renter.userId, 50_000n);
    await renter.page.reload();
    await expect(renter.page.getByText("Saldo Platform", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Saldo dipakai lebih dulu, sisanya dibayar lewat gateway.", { exact: true })).toBeVisible();

    await e2e.fixtures.creditBalance(renter.userId, 1_000_000n);
    await renter.page.reload();
    await expect(renter.page.getByText("Gateway pembayaran", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Buat pesanan", exact: true })).toBeEnabled();

    const debtorItemId = await e2e.fixtures.createItem({ name: "Debt Checkout Camera", rentalPriceTier: TIER });
    const debtor = await e2e.persona("renterDebtor");
    await e2e.fixtures.addCartLineForUser({ renterId: debtor.userId, itemId: debtorItemId, period: PERIOD });
    await debtor.page.goto("/checkout");
    await expect(debtor.page.getByText(/Anda punya tagihan tertunggak Rp\s50\.000/)).toBeVisible();
    await debtor.page.getByRole("link", { name: "Lihat rincian", exact: true }).click();
    await expect(debtor.page).toHaveURL(/\/account\/balance$/);
  });

  test("CHECKOUT-002 — create one order and navigate to its payment intent", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Checkout Order Camera", rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });

    await renter.page.goto("/checkout");
    const placeOrder = renter.page.getByRole("button", { name: "Buat pesanan", exact: true });
    await expect(placeOrder).toBeEnabled();
    await placeOrder.click();
    await expect(renter.page).toHaveURL(/\/checkout\/[^/]+\/payment$/);
    const orderId = paymentOrderId(renter.page);
    e2e.fixtures.trackOrder(orderId);
    await expect(renter.page.getByRole("heading", { name: "Pembayaran", exact: true })).toBeVisible();
    await expect(renter.page.getByText("Jumlah", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Batas waktu", { exact: true })).toBeVisible();
  });

  test("CHECKOUT-003 — complete mock payment through the dev simulator", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Payment Success Camera", rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const intent = await e2e.fixtures.getPaymentIntentForOrder(checkout.orderId);

    await renter.page.goto(`/checkout/${checkout.orderId}/payment`);
    await expect(renter.page.getByText("Menunggu pembayaran", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Jumlah", { exact: true })).toBeVisible();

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
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Pembayaran diterima.");
  });

  test("CHECKOUT-004 — show terminal payment states and create retry intents", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Retry Payment Camera", quantity: 4, rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    const labels = {
      failed: "Pembayaran gagal",
      cancelled: "Pembayaran dibatalkan",
      expired: "Batas waktu pembayaran habis",
    } as const;

    for (const state of Object.keys(labels) as (keyof typeof labels)[]) {
      const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
      const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
      await e2e.fixtures.setPaymentIntentState(checkout.paymentIntentId, state);

      await renter.page.goto(`/checkout/${checkout.orderId}/payment`);
      await expect(renter.page.getByText(labels[state], { exact: true })).toBeVisible();
      await expect(renter.page.getByRole("button", { name: "Bayar lagi", exact: true })).toBeEnabled();
      await renter.page.getByRole("button", { name: "Bayar lagi", exact: true }).click();
      await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Payment intent baru dibuat.");
      await expect(renter.page.getByText("Menunggu konfirmasi pembayaran", { exact: true })).toBeVisible();
    }
  });

  test("CHECKOUT-005 — poll until a terminal payment state and then stop", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "Polling Payment Camera", rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.setPaymentIntentState(checkout.paymentIntentId, "awaiting_gateway");

    let paymentStatusActions = 0;
    renter.page.on("request", (request) => {
      if (request.headers()["next-action"]) paymentStatusActions += 1;
    });
    await renter.page.goto(`/checkout/${checkout.orderId}/payment`);
    await expect(renter.page.getByText("Menunggu konfirmasi pembayaran", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Halaman ini otomatis memantau status setiap 4 detik.", { exact: true })).toBeVisible();

    await e2e.fixtures.setPaymentIntentState(checkout.paymentIntentId, "failed");
    await expect(renter.page.getByText("Pembayaran gagal", { exact: true })).toBeVisible({ timeout: 10_000 });
    const terminalRequestCount = paymentStatusActions;
    await renter.page.waitForTimeout(4_500);
    expect(paymentStatusActions).toBe(terminalRequestCount);
    await expect(renter.page.getByText("Pembayaran tidak selesai.", { exact: false })).toBeVisible();
  });

  test("CHECKOUT-006 — protect checkout and payment routes from unauthorised access", async ({ page, e2e }) => {
    await page.goto("/checkout");
    await expect(page).toHaveURL(/\/sign-in$/);

    const owner = await e2e.persona("renterReady");
    await owner.page.goto("/checkout");
    await expect(owner.page).toHaveURL(/\/cart$/);
    await owner.page.reload();
    await expect(owner.page).toHaveURL(/\/cart$/);

    const itemId = await e2e.fixtures.createItem({ name: "Foreign Payment Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: owner.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: owner.userId });
    const otherRenter = await e2e.persona("renterAddressless");

    await otherRenter.page.goto(`/checkout/${checkout.orderId}/payment`);
    await expect(otherRenter.page.getByRole("heading", { name: "404" })).toBeVisible();
    await expect(otherRenter.page.getByText("Rp", { exact: false })).toHaveCount(0);
    await otherRenter.page.goto(`/checkout/unknown-${e2e.namespace}/payment`);
    await expect(otherRenter.page.getByRole("heading", { name: "404" })).toBeVisible();
  });
});
