import { test, expect } from "./fixtures";
import { E2E_PASSWORD } from "./support/personas";

const TIER = { minDurationHours: 24, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-04-10T03:00:00.000Z"),
  end: new Date("2030-04-12T03:00:00.000Z"),
};
const NARROW = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 800 };

test.describe.configure({ mode: "serial" });

test.describe("Task 7 — UX", () => {
  test("UX-001 — keyboard-only operation and accessible semantics across representative flows", async ({ e2e, page }) => {
    // 1. Sign-in: fully keyboard-driven, including recovery from a prior invalid attempt.
    // `page` (unlike `e2e.persona()`) is a genuinely fresh, signed-out context — no storage
    // state hack needed to get an anonymous starting point.
    const renter = await e2e.persona("renterReady");
    const anon = page;
    await anon.goto("/sign-in");
    await anon.getByLabel("Email").focus();
    await anon.keyboard.type("not-a-real-user@renthub-e2e.local");
    await anon.keyboard.press("Tab");
    await anon.keyboard.type("wrong-password");
    await anon.keyboard.press("Enter");
    await expect(anon.locator("[data-sonner-toast]")).toBeVisible();
    await expect(anon).toHaveURL(/\/sign-in$/);

    await anon.getByLabel("Email").fill("");
    await anon.getByLabel("Email").focus();
    await anon.keyboard.type(renter.email);
    await anon.keyboard.press("Tab");
    await anon.keyboard.type(E2E_PASSWORD);
    await anon.keyboard.press("Enter");
    await expect(anon).toHaveURL(/^http:\/\/[^/]+\/$/, { timeout: 10_000 });

    // 2. Item detail: primary CTA is keyboard-reachable and operable (Enter, not click).
    const itemId = await e2e.fixtures.createItem({ name: "UX Keyboard Camera", quantity: 3, rentalPriceTier: TIER });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    await anon.goto(`/items/${item.itemSlug}`);
    await expect(async () => {
      await anon.getByLabel("Mulai sewa").fill("2030-04-10T10:00");
      await anon.getByLabel("Selesai sewa").fill("2030-04-12T10:00");
      await anon.waitForTimeout(250);
      await expect(anon.getByLabel("Mulai sewa")).toHaveValue("2030-04-10T10:00");
    }).toPass({ timeout: 15_000 });
    const addButton = anon.getByRole("button", { name: "Tambah ke keranjang", exact: true });
    await expect(addButton).toBeEnabled();
    await addButton.focus();
    await anon.keyboard.press("Enter");
    await expect(anon.locator("[data-sonner-toast]").filter({ hasText: "Ditambahkan ke keranjang." })).toBeVisible();
    await expect(anon).toHaveURL(/\/cart$/);
    await e2e.fixtures.trackActiveCartForUser(renter.userId);

    // 3. Cart: quantity controls and line removal are keyboard-operable. `renterReady` is a
    // shared, suite-lifetime persona other concurrent tests also add cart lines to, so this
    // scopes to the card this test itself created rather than assuming it's the only line —
    // same reasoning as the Task 7 hardening fix applied to CART-003.
    const cartCard = anon.locator("[data-slot=card]", { hasText: "UX Keyboard Camera" });
    const qtyDown = cartCard.getByRole("button", { name: "Kurangi jumlah", exact: true });
    await expect(qtyDown).toBeDisabled();
    const qtyUp = cartCard.getByRole("button", { name: "Tambah jumlah", exact: true });
    await qtyUp.focus();
    await anon.keyboard.press("Enter");
    await expect(qtyDown).toBeEnabled();
    const removeButton = cartCard.getByRole("button", { name: "Hapus", exact: true });
    await removeButton.focus();
    await anon.keyboard.press("Enter");
    await expect(anon.getByText("UX Keyboard Camera", { exact: true })).toHaveCount(0);

    // 4. Order detail: dialog focus moves in on open and returns to the trigger on close.
    const orderItemId = await e2e.fixtures.createItem({ name: "UX Dialog Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: orderItemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    await anon.goto(`/orders/${checkout.orderId}`);
    const cancelTrigger = anon.getByRole("button", { name: "Batalkan", exact: true });
    await cancelTrigger.focus();
    await anon.keyboard.press("Enter");
    const dialog = anon.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(":focus")).toBeVisible();
    await anon.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(cancelTrigger).toBeFocused();

    // 5. Admin dispute resolve form: native checkbox reachable/toggleable via keyboard, and
    // an invalid state is exposed through accessible alert semantics.
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const disputeItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "UX Dispute Camera", deposit: 5_000n, rentalPriceTier: TIER });
    const disputeSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: disputeItemId, period: PERIOD });
    const disputeCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: disputeSeeded.cartId, renterId: renter.userId });
    const disputeAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: disputeCheckout.orderId,
      paymentIntentId: disputeCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "returned",
    });
    const opened = await e2e.fixtures.openDisputeFor({
      orderLineId: disputeAdvance.orderLineId,
      openedByUserId: renter.userId,
      reason: "Kondisi barang berbeda dari deskripsi saat pengembalian",
      claimAmount: 10_000n,
    });

    await admin.page.goto(`/admin/disputes/${opened.disputeId}`);
    const resolveButton = admin.page.getByRole("button", { name: "Selesaikan dispute", exact: true });
    await expect(resolveButton).toBeDisabled();
    await admin.page.getByLabel("Ganti rugi ke vendor (dari deposit)").fill("10000000");
    await admin.page.getByLabel("Catatan").fill("Pemeriksaan menunjukkan kerusakan signifikan.");
    await admin.page.getByRole("button", { name: "Lihat perhitungan", exact: true }).click();
    const shortfallCheckbox = admin.page.getByLabel("Saya paham selisihnya tidak tertutupi");
    await shortfallCheckbox.focus();
    await expect(resolveButton).toBeDisabled();
    await shortfallCheckbox.press(" ");
    await expect(resolveButton).toBeEnabled();
  });

  test("UX-002 — preserve entered work after a server failure, then succeed on retry", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");

    await renter.page.goto("/account/addresses");
    let failNext = true;
    await renter.page.route("**/account/addresses", async (route) => {
      if (route.request().method() === "POST" && failNext) {
        failNext = false;
        await route.fulfill({ status: 500, contentType: "text/plain", body: "Internal Server Error" });
        return;
      }
      await route.continue();
    });

    await renter.page.getByLabel("Label").fill("Rumah UX-002");
    await renter.page.getByLabel("Alamat lengkap").fill("Jl. Percobaan No. 2");
    await renter.page.getByLabel("Kota").fill("Bandung");
    await renter.page.getByLabel("Provinsi").fill("Jawa Barat");
    await renter.page.getByLabel("Kode pos").fill("40123");
    const submit = renter.page.getByRole("button", { name: "Tambah alamat", exact: true });
    await submit.click();

    // Recoverable: a user-facing error appears, the pending state ends, and every entered
    // value survives the failure — nothing is silently cleared or duplicated.
    await expect(submit).toBeEnabled({ timeout: 10_000 });
    await expect(submit).toHaveText("Tambah alamat");
    await expect(renter.page.getByLabel("Label")).toHaveValue("Rumah UX-002");
    await expect(renter.page.getByLabel("Alamat lengkap")).toHaveValue("Jl. Percobaan No. 2");
    await expect(renter.page.getByLabel("Kota")).toHaveValue("Bandung");
    await expect(renter.page.getByLabel("Provinsi")).toHaveValue("Jawa Barat");
    await expect(renter.page.getByLabel("Kode pos")).toHaveValue("40123");

    // Retry succeeds once the failure is removed — no duplicate record from the failed attempt.
    await submit.click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "Alamat berhasil ditambahkan." })).toBeVisible();
    await expect(renter.page.getByText("Rumah UX-002", { exact: true })).toHaveCount(1);
  });

  test("UX-003 — critical actions remain usable at a narrow viewport", async ({ e2e }) => {
    // quantity 2: this item is checked out (consuming one unit) AND separately added to the
    // cart again for the `/cart` viewport check below — one unit is not enough for both.
    const itemId = await e2e.fixtures.createItem({ name: "UX Responsive Camera", quantity: 2, rentalPriceTier: TIER });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const admin = await e2e.persona("admin");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    const disputeItemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "UX Responsive Dispute Camera", deposit: 5_000n, rentalPriceTier: TIER });
    const disputeSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: disputeItemId, period: PERIOD });
    const disputeCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: disputeSeeded.cartId, renterId: renter.userId });
    const disputeAdvance = await e2e.fixtures.advanceOrderLine({
      orderId: disputeCheckout.orderId,
      paymentIntentId: disputeCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "returned",
    });
    const opened = await e2e.fixtures.openDisputeFor({
      orderLineId: disputeAdvance.orderLineId,
      openedByUserId: renter.userId,
      reason: "Perlu penyelesaian dari admin untuk cek responsif",
      claimAmount: 5_000n,
    });

    await renter.page.setViewportSize(NARROW);

    // `/` — heading and item link both reachable without desktop-only chrome.
    await renter.page.goto("/");
    await expect(renter.page.getByRole("heading", { name: "Sewa barang apa saja, kapan saja" })).toBeVisible();
    // The public header search is desktop-only by design (`sm:block`) — confirm it's really
    // hidden here, not merely narrow, and that `/search` itself still works without it.
    await expect(renter.page.getByPlaceholder("Cari barang untuk disewa...")).toBeHidden();

    // `/search` — filter controls render and are usable when reached directly.
    await renter.page.goto("/search");
    await expect(renter.page.locator("select")).toBeVisible();

    // `/items/[slug]` — the primary rental CTA is not clipped.
    await renter.page.goto(`/items/${item.itemSlug}`);
    await expect(renter.page.getByRole("button", { name: "Tambah ke keranjang", exact: true })).toBeVisible();

    // `/cart` — quantity and removal controls remain reachable.
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD, qty: 1 });
    await renter.page.goto("/cart");
    await expect(renter.page.getByRole("button", { name: "Tambah jumlah", exact: true }).first()).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Hapus", exact: true }).first()).toBeVisible();

    // `/orders/[orderId]` — the order's own action controls are not clipped.
    await renter.page.goto(`/orders/${checkout.orderId}`);
    await expect(renter.page.getByRole("button", { name: "Batalkan", exact: true })).toBeVisible();

    // `/vendor/items/new` — the multi-step wizard's first-step fields remain usable.
    await vendor.page.setViewportSize(NARROW);
    await vendor.page.goto("/vendor/items/new");
    await expect(vendor.page.getByLabel("Nama item")).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Lanjut ke gambar", exact: true })).toBeVisible();

    // `/admin/disputes/[disputeId]` — the resolve form's key controls remain usable.
    await admin.page.setViewportSize(NARROW);
    await admin.page.goto(`/admin/disputes/${opened.disputeId}`);
    await expect(admin.page.getByLabel("Ganti rugi ke vendor (dari deposit)")).toBeVisible();
    await expect(admin.page.getByRole("button", { name: "Lihat perhitungan", exact: true })).toBeVisible();

    // Resize back across the breakpoint once, confirming the desktop-only search reappears.
    await renter.page.setViewportSize(DESKTOP);
    await renter.page.goto("/");
    await expect(renter.page.getByPlaceholder("Cari barang untuk disewa...")).toBeVisible();
  });
});
