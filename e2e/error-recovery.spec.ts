import { test, expect } from "./fixtures";

/**
 * Task 7 follow-up: `address-manager.tsx`'s original bug (a Server Action's transport/
 * server-boundary failure threw instead of resolving to `ActionResult`, leaving `pending`
 * stuck forever with no user feedback) turned out to be a repeated pattern, not a one-off —
 * present in every client component below before this file's matching app fixes. Each test
 * here proves the try/catch/finally fix on its own surface: a failed attempt shows a
 * recognizable error toast, ends the pending state, and changes nothing; a retry then
 * succeeds normally. Same shape as UX-002's address-form test.
 */

const TIER = { minDurationHours: 24, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-05-10T03:00:00.000Z"),
  end: new Date("2030-05-12T03:00:00.000Z"),
};
const SERVER_ERROR_TOAST = "Gagal menghubungi server. Coba lagi.";

// Several of these tests place a real order for `renterReady` — a shared, suite-lifetime
// persona. Checkout processes its *entire* active cart, not just the line a given test added
// (unlike the `/cart` page, which each test can scope to its own card), so two of these tests
// checking out concurrently could bundle each other's lines into one order and then each
// test's own fixture cleanup — which only knows about its own item — would fail to sweep the
// other's reservation before deleting the shared order line. Same reasoning already applied
// to `cart-checkout.spec.ts` and `ux.spec.ts`.
test.describe.configure({ mode: "serial" });

test.describe("Task 7 — error-recovery hardening", () => {
  test("ERR-CART — updating a cart line recovers from a server failure", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "TryCatch Cart Camera", quantity: 3, rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD, qty: 1 });

    await renter.page.goto("/cart");
    const card = renter.page.locator("[data-slot=card]", { hasText: "TryCatch Cart Camera" });
    const qtyDown = card.getByRole("button", { name: "Kurangi jumlah", exact: true });
    const qtyUp = card.getByRole("button", { name: "Tambah jumlah", exact: true });
    await expect(qtyUp).toBeEnabled();
    await expect(qtyDown).toBeDisabled(); // qty is 1

    let failNext = true;
    await renter.page.route("**/cart", async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    // Recoverable: error toast shown, button re-enabled, qty unchanged (still 1 -> Kurangi disabled).
    await qtyUp.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: SERVER_ERROR_TOAST })).toBeVisible();
    await expect(qtyUp).toBeEnabled();
    await expect(qtyDown).toBeDisabled();

    // Retry succeeds once the failure is removed.
    await qtyUp.click();
    await expect(qtyDown).toBeEnabled();
  });

  test("ERR-CHECKOUT — placing an order recovers from a server failure", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "TryCatch Checkout Camera", rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });

    await renter.page.goto("/checkout");
    const placeOrder = renter.page.getByRole("button", { name: "Buat pesanan", exact: true });
    await expect(placeOrder).toBeEnabled();

    let failNext = true;
    await renter.page.route("**/checkout", async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    await placeOrder.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: SERVER_ERROR_TOAST })).toBeVisible();
    await expect(placeOrder).toBeEnabled();
    await expect(placeOrder).toHaveText("Buat pesanan");
    await expect(renter.page).toHaveURL(/\/checkout$/);

    await placeOrder.click();
    await expect(renter.page).toHaveURL(/\/checkout\/[^/]+\/payment$/);
    const orderId = new URL(renter.page.url()).pathname.split("/")[2];
    e2e.fixtures.trackOrder(orderId);
  });

  test("ERR-PAYMENT — retrying a failed payment recovers from a server failure", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "TryCatch Payment Camera", rentalPriceTier: TIER });
    const renter = await e2e.persona("renterReady");
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.setPaymentIntentState(checkout.paymentIntentId, "expired");

    const paymentUrl = `/checkout/${checkout.orderId}/payment`;
    await Promise.all([
      renter.page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().includes(paymentUrl),
      ),
      renter.page.goto(paymentUrl),
    ]);

    const retryButton = renter.page.getByRole("button", { name: "Bayar lagi", exact: true });
    await expect(retryButton).toBeEnabled();
    await expect(renter.page.getByText("Batas waktu pembayaran habis", { exact: true })).toBeVisible();

    // The status query polls only while non-terminal (`TERMINAL.includes(state)` stops
    // `refetchInterval`); `expired` is terminal, and the mount-time fetch above already
    // resolved, so no other request can race with the interceptor armed below.
    let failNext = true;
    await renter.page.route(`**${paymentUrl}`, async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    await retryButton.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: SERVER_ERROR_TOAST })).toBeVisible();
    await expect(retryButton).toBeEnabled();
    await expect(renter.page.getByText("Batas waktu pembayaran habis", { exact: true })).toBeVisible();

    await retryButton.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "Payment intent baru dibuat." })).toBeVisible();
    // `retryPaymentAction` mints the replacement `pending`, then calls `requestGatewayCharge`
    // synchronously before returning — by the time the client sees success, the intent is
    // already `awaiting_gateway`, never observably `pending` (payment/service.ts:112).
    await expect(renter.page.getByText("Menunggu konfirmasi pembayaran", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Bayar lagi", exact: true })).toHaveCount(0);
  });

  test("ERR-ADD-TO-CART — adding an item to the cart recovers from a server failure", async ({ e2e }) => {
    const itemId = await e2e.fixtures.createItem({ name: "TryCatch AddToCart Camera", quantity: 3, rentalPriceTier: TIER });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const renter = await e2e.persona("renterReady");

    await renter.page.goto(`/items/${item.itemSlug}`);
    const addButton = renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true });
    // Waiting for enabled implies the mount-time availability lookup (a separate Server
    // Action against this same URL) has already settled — nothing else will POST here until
    // the click below, so the interceptor only ever sees the add-to-cart request.
    await expect(addButton).toBeEnabled({ timeout: 15_000 });

    let failNext = true;
    await renter.page.route(`**/items/${item.itemSlug}`, async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    await addButton.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: SERVER_ERROR_TOAST })).toBeVisible();
    await expect(addButton).toBeEnabled();
    await expect(renter.page).toHaveURL(new RegExp(`/items/${item.itemSlug}$`));

    await addButton.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "Ditambahkan ke keranjang." })).toBeVisible();
    await expect(renter.page).toHaveURL(/\/cart$/);
    await e2e.fixtures.trackActiveCartForUser(renter.userId);
  });

  test("ERR-ITEM-WIZARD — saving item info recovers from a server failure", async ({ e2e }) => {
    const vendor = await e2e.persona("vendorOwner");
    const taxo = await e2e.fixtures.createTaxonomy();

    let failNext = true;
    await vendor.page.route("**/vendor/items/new", async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    await vendor.page.goto("/vendor/items/new");
    await vendor.page.getByLabel("Nama item").fill("TryCatch Wizard Camera");
    await vendor.page.getByLabel("Kategori", { exact: true }).selectOption({ label: taxo.categoryName });
    await vendor.page.getByLabel("Sub-kategori").selectOption({ label: taxo.subcategoryName });
    await vendor.page.getByLabel("Satuan").selectOption({ label: taxo.unitName });
    await vendor.page.getByLabel("Kebijakan pembatalan").selectOption({ label: taxo.policyName });

    const submit = vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true });
    await submit.click();

    // Recoverable: error toast, button re-enabled, entered values preserved, still on step 1.
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: SERVER_ERROR_TOAST })).toBeVisible();
    await expect(submit).toBeEnabled();
    await expect(vendor.page.getByLabel("Nama item")).toHaveValue("TryCatch Wizard Camera");
    await expect(vendor.page.getByText("2. Gambar Item", { exact: true })).toHaveCount(0);

    await submit.click();
    await expect(vendor.page.locator("[data-sonner-toast]").filter({ hasText: "Info item tersimpan. Lanjut tambah gambar." })).toBeVisible();
    await expect(vendor.page.getByText("2. Gambar Item", { exact: true })).toBeVisible();

    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    await e2e.fixtures.findItemIdByName(store.storeId, "TryCatch Wizard Camera");
  });
});
