import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

const PERIOD = {
  start: new Date("2030-01-20T03:00:00.000Z"),
  end: new Date("2030-01-22T03:00:00.000Z"),
};
const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const HUNDRED_PERCENT_TIER = [
  { minHoursBeforeStart: 168, refundPercent: 100 },
  { minHoursBeforeStart: 24, refundPercent: 50 },
  { minHoursBeforeStart: 0, refundPercent: 0 },
];

function itemLink(page: Page, itemName: string) {
  return page.getByRole("link", { name: itemName, exact: true });
}

/**
 * `next dev` hydrates a page's first controlled input a beat after first paint — a `.fill()`
 * landing in that window is silently reverted once hydration commits, and under worker
 * contention the revert can land late enough to also erase a field filled after it. Retrying
 * every fill in the group together, re-checking all of them each attempt, rides out the race
 * without weakening any final assertion. Same helper as e2e/cart-checkout.spec.ts's
 * `fillDateTimeLocalFields` — duplicated locally rather than shared, matching how each Task's
 * spec file already owns its own small helpers.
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

test.describe("Task 4 — Order + Account", () => {
  test("ORDER-001 — list own orders, open detail, and observe lifecycle state", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const otherRenter = await e2e.persona("renterDebtor");

    const firstItemId = await e2e.fixtures.createItem({ name: "Orders List Camera", rentalPriceTier: TIER });
    const firstItem = await e2e.fixtures.getItemRouteData(firstItemId);
    const secondItemId = await e2e.fixtures.createItemInStore(firstItem.storeId, {
      name: "Orders List Tripod",
      rentalPriceTier: TIER,
    });
    const secondItem = await e2e.fixtures.getItemRouteData(secondItemId);
    const vendorUserId = await e2e.fixtures.getStoreOwnerId(firstItem.storeId);

    const seededFirst = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: firstItemId, period: PERIOD });
    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: secondItemId, period: PERIOD, fleetId: "motor" });
    const multiLineOrder = await e2e.fixtures.checkoutCartForUser({ cartId: seededFirst.cartId, renterId: renter.userId });
    const firstOrderLineId = await e2e.fixtures.getOrderLineId(multiLineOrder.orderId, firstItemId);

    const terminalItemId = await e2e.fixtures.createItem({ name: "Orders List Terminal Camera", rentalPriceTier: TIER });
    const terminalSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: terminalItemId, period: PERIOD });
    const terminalOrder = await e2e.fixtures.checkoutCartForUser({ cartId: terminalSeeded.cartId, renterId: renter.userId });
    const terminalItem = await e2e.fixtures.getItemRouteData(terminalItemId);
    const terminalVendorId = await e2e.fixtures.getStoreOwnerId(terminalItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: terminalOrder.orderId,
      paymentIntentId: terminalOrder.paymentIntentId,
      vendorUserId: terminalVendorId,
      to: "completed",
    });

    const foreignItemId = await e2e.fixtures.createItem({ name: "Orders List Foreign Camera", rentalPriceTier: TIER });
    const foreignSeeded = await e2e.fixtures.addCartLineForUser({ renterId: otherRenter.userId, itemId: foreignItemId, period: PERIOD });
    await e2e.fixtures.checkoutCartForUser({ cartId: foreignSeeded.cartId, renterId: otherRenter.userId });

    await e2e.fixtures.payOrderCheckout({ paymentIntentId: multiLineOrder.paymentIntentId });

    await renter.page.goto("/orders");
    await expect(renter.page.getByText(/Orders List Camera \+ 1 lainnya/)).toBeVisible();
    await expect(renter.page.getByText("Orders List Terminal Camera", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Orders List Foreign Camera", { exact: true })).toHaveCount(0);

    await renter.page.getByText(/Orders List Camera \+ 1 lainnya/).click();
    await expect(renter.page).toHaveURL(new RegExp(`/orders/${multiLineOrder.orderId}$`));
    await expect(renter.page.getByText(`Order #${multiLineOrder.orderId.slice(0, 8)}`, { exact: true })).toBeVisible();
    await expect(itemLink(renter.page, firstItem.itemName)).toBeVisible();
    await expect(itemLink(renter.page, secondItem.itemName)).toBeVisible();
    await expect(renter.page.getByText("Menunggu konfirmasi toko", { exact: true }).first()).toBeVisible();
    await renter.page.getByText("Riwayat status", { exact: true }).first().click();
    await expect(renter.page.locator("details").first().getByText(/Menunggu konfirmasi toko/)).toBeVisible();

    // Mixed line statuses: one line moves ahead while the other is still awaiting confirmation
    // — the order stays visible and both statuses remain visible for their own line.
    await e2e.fixtures.confirmOrderLine({ orderLineId: firstOrderLineId, vendorUserId });
    await renter.page.reload();
    // The aggregate status (top of page) still reads the worse of the two lines —
    // "awaitingConfirmation" outranks "waitingForDelivery" — while the confirmed line's own
    // badge has moved on.
    await expect(renter.page.getByText("Menunggu konfirmasi toko", { exact: true }).first()).toBeVisible();
    await expect(renter.page.getByText("Menunggu pengiriman", { exact: true })).toBeVisible();

    await renter.page.goto(`/orders/${terminalOrder.orderId}`);
    await expect(renter.page.getByText("Selesai", { exact: true }).first()).toBeVisible();
  });

  test("ORDER-002 — preview and confirm cancellation with the displayed refund", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const itemId = await e2e.fixtures.createItem({
      name: "Cancel Preview Camera",
      deposit: 20_000n,
      rentalPriceTier: TIER,
      cancellationPolicyTiers: HUNDRED_PERCENT_TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkoutResult.paymentIntentId });

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await renter.page.getByRole("button", { name: "Batalkan", exact: true }).click();
    await expect(renter.page.getByRole("heading", { name: "Batalkan Cancel Preview Camera?" })).toBeVisible();
    await expect(renter.page.getByText("Menghitung refund...", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Persentase refund sewa", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("100%", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Refund deposit", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Total dikembalikan", { exact: true })).toBeVisible();

    const confirmButton = renter.page.getByRole("button", { name: "Ya, batalkan", exact: true });
    await expect(confirmButton).toBeEnabled();
    await confirmButton.click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("dikembalikan ke Saldo Platform");
    await expect(renter.page.getByRole("button", { name: "Batalkan", exact: true })).toHaveCount(0);
    await expect(renter.page.getByText("Dibatalkan", { exact: true }).first()).toBeVisible();
  });

  test("ORDER-003 — reject cancellation once fulfillment has moved past it, and hide it once terminal", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    const racingItemId = await e2e.fixtures.createItem({ name: "Cancel Race Camera", rentalPriceTier: TIER });
    const racingSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: racingItemId, period: PERIOD });
    const racingCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: racingSeeded.cartId, renterId: renter.userId });
    const racingItem = await e2e.fixtures.getItemRouteData(racingItemId);
    const racingVendorId = await e2e.fixtures.getStoreOwnerId(racingItem.storeId);
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: racingCheckout.paymentIntentId });

    await renter.page.goto(`/orders/${racingCheckout.orderId}`);
    await renter.page.getByRole("button", { name: "Batalkan", exact: true }).click();
    await expect(renter.page.getByText("Total dikembalikan", { exact: true })).toBeVisible();

    // Fulfillment races ahead of the open dialog, past the point cancellation is legal.
    await e2e.fixtures.advanceOrderLine({
      orderId: racingCheckout.orderId,
      paymentIntentId: racingCheckout.paymentIntentId,
      vendorUserId: racingVendorId,
      to: "renting",
    });

    await renter.page.getByRole("button", { name: "Ya, batalkan", exact: true }).click();
    const toast = renter.page.locator("[data-sonner-toast]");
    await expect(toast).toContainText("tidak bisa dibatalkan");
    await expect(toast).not.toContainText("Illegal transition");

    const terminalItemId = await e2e.fixtures.createItem({ name: "Cancel Terminal Camera", rentalPriceTier: TIER });
    const terminalSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: terminalItemId, period: PERIOD });
    const terminalCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: terminalSeeded.cartId, renterId: renter.userId });
    const terminalItem = await e2e.fixtures.getItemRouteData(terminalItemId);
    const terminalVendorId = await e2e.fixtures.getStoreOwnerId(terminalItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: terminalCheckout.orderId,
      paymentIntentId: terminalCheckout.paymentIntentId,
      vendorUserId: terminalVendorId,
      to: "completed",
    });

    await renter.page.goto(`/orders/${terminalCheckout.orderId}`);
    await expect(renter.page.getByText("Selesai", { exact: true }).first()).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Batalkan", exact: true })).toHaveCount(0);
  });

  test("ORDER-004 — request a reschedule and an extension, both with a positive price delta", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    const rescheduleItemId = await e2e.fixtures.createItem({
      name: "Reschedule Delta Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const rescheduleSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: rescheduleItemId, period: PERIOD });
    const rescheduleCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: rescheduleSeeded.cartId, renterId: renter.userId });
    const rescheduleItem = await e2e.fixtures.getItemRouteData(rescheduleItemId);
    const rescheduleVendorId = await e2e.fixtures.getStoreOwnerId(rescheduleItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: rescheduleCheckout.orderId,
      paymentIntentId: rescheduleCheckout.paymentIntentId,
      vendorUserId: rescheduleVendorId,
      to: "waitingForDelivery",
    });

    await renter.page.goto(`/orders/${rescheduleCheckout.orderId}`);
    await renter.page.getByRole("button", { name: "Ubah tanggal", exact: true }).click();
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", "2030-02-01T10:00"],
      ["Selesai sewa baru", "2030-02-05T10:00"],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("dibayar setelah pemilik menyetujui");
    await expect(renter.page.getByText("Menunggu persetujuan pemilik", { exact: true })).toBeVisible();
    await expect(renter.page.getByText(/Selisih tambahan Rp/)).toBeVisible();
    // A second request is suppressed while one is already live.
    await expect(renter.page.getByRole("button", { name: "Ubah tanggal", exact: true })).toHaveCount(0);

    const extendItemId = await e2e.fixtures.createItem({
      name: "Extend Delta Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const extendSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: extendItemId, period: PERIOD });
    const extendCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: extendSeeded.cartId, renterId: renter.userId });
    const extendItem = await e2e.fixtures.getItemRouteData(extendItemId);
    const extendVendorId = await e2e.fixtures.getStoreOwnerId(extendItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: extendCheckout.orderId,
      paymentIntentId: extendCheckout.paymentIntentId,
      vendorUserId: extendVendorId,
      to: "renting",
    });

    await renter.page.goto(`/orders/${extendCheckout.orderId}`);
    await renter.page.getByRole("button", { name: "Perpanjang sewa", exact: true }).click();
    await fillDateTimeLocalFields(renter.page, [["Perpanjang sampai", "2030-01-26T10:00"]]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("dibayar setelah pemilik menyetujui");
    await expect(renter.page.getByText("Menunggu persetujuan pemilik", { exact: true })).toBeVisible();
  });

  test("ORDER-005 — display credit/no-delta reschedule and reject invalid ranges", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    const creditItemId = await e2e.fixtures.createItem({
      name: "Reschedule Credit Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const creditSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: creditItemId, period: PERIOD });
    const creditCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: creditSeeded.cartId, renterId: renter.userId });
    const creditItem = await e2e.fixtures.getItemRouteData(creditItemId);
    const creditVendorId = await e2e.fixtures.getStoreOwnerId(creditItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: creditCheckout.orderId,
      paymentIntentId: creditCheckout.paymentIntentId,
      vendorUserId: creditVendorId,
      to: "waitingForDelivery",
    });

    await renter.page.goto(`/orders/${creditCheckout.orderId}`);
    await renter.page.getByRole("button", { name: "Ubah tanggal", exact: true }).click();

    // Blank dates: nothing to send, and the attempt does not mutate anything.
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Tanggal tujuan belum lengkap");

    // Reversed range: end before start.
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", "2030-02-05T10:00"],
      ["Selesai sewa baru", "2030-02-01T10:00"],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText("akhir harus setelah mulai");

    // Too close to now for the item's lead time (instant booking: 1 hour) — both ends stay
    // near "now" so this fails the lead-time check, not the overlap check against the
    // (distant, 2030) current period.
    const soonStart = new Date(Date.now() + 5 * 60_000);
    const soonEnd = new Date(Date.now() + 65 * 60_000);
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", soonStart.toISOString().slice(0, 16)],
      ["Selesai sewa baru", soonEnd.toISOString().slice(0, 16)],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText("terlalu dekat");

    // Valid shorter period — a credit, not a charge.
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", "2030-02-01T10:00"],
      ["Selesai sewa baru", "2030-02-02T10:00"],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText("dikreditkan ke Saldo Platform");
    await expect(renter.page.getByText(/Kelebihan Rp.*dikreditkan ke Saldo Platform/).first()).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByText("Menunggu persetujuan pemilik", { exact: true })).toBeVisible();

    // Same-duration move — no price change at all.
    const noDeltaItemId = await e2e.fixtures.createItem({
      name: "Reschedule NoDelta Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const noDeltaSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: noDeltaItemId, period: PERIOD });
    const noDeltaCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: noDeltaSeeded.cartId, renterId: renter.userId });
    const noDeltaItem = await e2e.fixtures.getItemRouteData(noDeltaItemId);
    const noDeltaVendorId = await e2e.fixtures.getStoreOwnerId(noDeltaItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: noDeltaCheckout.orderId,
      paymentIntentId: noDeltaCheckout.paymentIntentId,
      vendorUserId: noDeltaVendorId,
      to: "waitingForDelivery",
    });

    await renter.page.goto(`/orders/${noDeltaCheckout.orderId}`);
    await renter.page.getByRole("button", { name: "Ubah tanggal", exact: true }).click();
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", "2030-03-01T10:00"],
      ["Selesai sewa baru", "2030-03-03T10:00"],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText("tanpa selisih biaya");
    await expect(renter.page.getByText("Tanpa selisih biaya", { exact: true })).toBeVisible();
  });

  test("ORDER-006 — approve a renter reschedule and complete the required top-up", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const vendorStore = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(vendorStore.storeId, {
      name: "Reschedule Approve Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkoutResult.orderId,
      paymentIntentId: checkoutResult.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await renter.page.getByRole("button", { name: "Ubah tanggal", exact: true }).click();
    await fillDateTimeLocalFields(renter.page, [
      ["Mulai sewa baru", "2030-02-01T10:00"],
      ["Selesai sewa baru", "2030-02-06T10:00"],
    ]);
    await renter.page.getByRole("button", { name: "Kirim permintaan", exact: true }).click();
    await expect(renter.page.getByText("Menunggu persetujuan pemilik", { exact: true })).toBeVisible();

    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await expect(vendor.page.getByText("Permintaan ubah jadwal", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText(/Penyewa membayar tambahan Rp/)).toBeVisible();
    await vendor.page.getByRole("button", { name: "Setujui", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]")).toContainText("Permintaan disetujui.");
    await expect(vendor.page.getByText("Disetujui — menunggu pembayaran selisih", { exact: true })).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByText("Disetujui — menunggu pembayaran selisih", { exact: true })).toBeVisible();

    const intent = await e2e.fixtures.getPaymentIntentForOrder(checkoutResult.orderId);
    await renter.page.goto(`/checkout/${checkoutResult.orderId}/payment`);
    const simulator = await renter.context.newPage();
    try {
      await simulator.goto("/dev/payment-simulator");
      await simulator.getByLabel("Payment intent ID").fill(intent.id);
      await simulator.getByRole("button", { name: "Simulasikan pembayaran berhasil", exact: true }).click();
      await expect(simulator.locator("pre")).toContainText("captured");
    } finally {
      await simulator.close();
    }

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await expect(renter.page.getByText("Sudah diterapkan", { exact: true })).toBeVisible();
    await expect(renter.page.getByText(/6 Feb 2030/).first()).toBeVisible();

    // Journey E gap (Task 7): the vendor's own view was never re-checked after the top-up
    // payment landed — only the renter's post-payment state was verified. State convergence
    // has to hold coming OUT of the payment step too, from the vendor's independent context.
    await vendor.page.reload();
    await expect(vendor.page.getByText(/6 Feb 2030/).first()).toBeVisible();
    await expect(vendor.page.getByText("Disetujui — menunggu pembayaran selisih", { exact: true })).toHaveCount(0);
    // "Permintaan ubah jadwal" is a permanent section heading once any request has existed
    // (`reschedule-panel.tsx`) — only its state badge changes, to the terminal "applied" label.
    await expect(vendor.page.getByText("Sudah diterapkan", { exact: true })).toBeVisible();
  });

  test("ORDER-007 — decline a reschedule request and expire an abandoned one", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const vendorStore = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const declineItemId = await e2e.fixtures.createItemInStore(vendorStore.storeId, {
      name: "Reschedule Decline Camera",
      bookingType: "instant",
      rentalPriceTier: TIER,
    });
    const declineSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: declineItemId, period: PERIOD });
    const declineCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: declineSeeded.cartId, renterId: renter.userId });
    const { orderLineId: declineOrderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: declineCheckout.orderId,
      paymentIntentId: declineCheckout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "waitingForDelivery",
    });
    await e2e.fixtures.requestRescheduleFor({
      orderLineId: declineOrderLineId,
      renterId: renter.userId,
      kind: "reschedule",
      newPeriod: { start: new Date("2030-02-10T03:00:00.000Z"), end: new Date("2030-02-12T03:00:00.000Z") },
    });

    await vendor.page.goto(`/vendor/orders/${declineOrderLineId}`);
    await vendor.page.getByRole("button", { name: "Tolak", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]")).toContainText("Permintaan ditolak.");
    await expect(vendor.page.getByText("Ditolak pemilik", { exact: true })).toBeVisible();

    await renter.page.goto(`/orders/${declineCheckout.orderId}`);
    await expect(renter.page.getByText("Ditolak pemilik", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Ubah tanggal", exact: true })).toBeVisible();
    expect(await e2e.fixtures.getOrderLineStatus(declineOrderLineId)).toBe("waitingForDelivery");

    const expireItemId = await e2e.fixtures.createItem({ name: "Reschedule Expire Camera", bookingType: "instant", rentalPriceTier: TIER });
    const expireSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: expireItemId, period: PERIOD });
    const expireCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: expireSeeded.cartId, renterId: renter.userId });
    const expireItem = await e2e.fixtures.getItemRouteData(expireItemId);
    const expireVendorId = await e2e.fixtures.getStoreOwnerId(expireItem.storeId);
    const { orderLineId: expireOrderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: expireCheckout.orderId,
      paymentIntentId: expireCheckout.paymentIntentId,
      vendorUserId: expireVendorId,
      to: "waitingForDelivery",
    });
    await e2e.fixtures.requestRescheduleFor({
      orderLineId: expireOrderLineId,
      renterId: renter.userId,
      kind: "reschedule",
      newPeriod: { start: new Date("2030-03-10T03:00:00.000Z"), end: new Date("2030-03-12T03:00:00.000Z") },
      now: new Date(Date.now() - 48 * 60 * 60_000),
    });
    await e2e.fixtures.expireRescheduleRequestsNow();

    await renter.page.goto(`/orders/${expireCheckout.orderId}`);
    await expect(renter.page.getByText("Kedaluwarsa", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Ubah tanggal", exact: true })).toBeVisible();
  });

  test("ORDER-008 — open, message, and withdraw a renter dispute, then inspect it as the vendor", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const vendorStore = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(vendorStore.storeId, {
      name: "Dispute Panel Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkoutResult.orderId,
      paymentIntentId: checkoutResult.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "returned",
    });

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true }).click();
    await renter.page.getByPlaceholder("Jelaskan masalahnya (minimal 10 karakter)").fill("Barang datang dalam kondisi rusak parah.");
    await renter.page.getByPlaceholder("Nilai klaim dalam rupiah (opsional)").fill("50000");
    await renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Sengketa diajukan.");
    await expect(renter.page.getByText("Sedang ditinjau", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Diajukan oleh Penyewa (Anda)", { exact: true })).toBeVisible();

    await renter.page.getByPlaceholder("Tulis pesan untuk pihak lain dan admin").fill("Mohon segera ditinjau, terima kasih.");
    await renter.page.getByRole("button", { name: "Kirim pesan", exact: true }).click();
    await expect(renter.page.getByText("Mohon segera ditinjau, terima kasih.", { exact: true })).toBeVisible();

    await renter.page.getByRole("button", { name: "Tarik sengketa", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").last()).toContainText("Sengketa ditarik kembali.");
    await expect(renter.page.getByText("Ditarik kembali", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true })).toHaveCount(0);

    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await expect(vendor.page.getByText("Ditarik kembali", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("Diajukan oleh Penyewa", { exact: true })).toBeVisible();
    await expect(vendor.page.getByText("Mohon segera ditinjau, terima kasih.", { exact: true })).toBeVisible();
  });

  test("ORDER-009 — display a resolved dispute's deposit settlement", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const admin = await e2e.persona("admin");

    const itemId = await e2e.fixtures.createItem({
      name: "Dispute Settlement Camera",
      deposit: 100_000n,
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const item = await e2e.fixtures.getItemRouteData(itemId);
    const vendorUserId = await e2e.fixtures.getStoreOwnerId(item.storeId);
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkoutResult.orderId,
      paymentIntentId: checkoutResult.paymentIntentId,
      vendorUserId,
      to: "returned",
    });

    const opened = await e2e.fixtures.openDisputeFor({
      orderLineId,
      openedByUserId: vendorUserId,
      reason: "Unit tripod kembali dengan kaki patah, klaim ganti rugi.",
      claimAmount: 150_000n,
    });
    await e2e.fixtures.resolveDisputeAsAdmin({
      disputeId: opened.disputeId,
      adminId: admin.userId,
      awardToVendor: 150_000n,
      note: "Bukti foto kerusakan sudah diverifikasi.",
    });

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await expect(renter.page.getByText("Selesai", { exact: true }).first()).toBeVisible();
    await expect(renter.page.getByText("Rincian pembagian deposit", { exact: true })).toBeVisible();
    await expect(renter.page.getByText(/Ke pemilik barang: Rp\s100\.000/)).toBeVisible();
    await expect(renter.page.getByText(/Ke penyewa: Rp\s0/)).toBeVisible();
    await expect(renter.page.getByText(/Tidak tertutupi sepenuhnya: pemilik barang Rp\s50\.000/)).toBeVisible();
    await expect(renter.page.getByText("Catatan admin: Bukti foto kerusakan sudah diverifikasi.", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Ajukan sengketa", exact: true })).toHaveCount(0);
    await expect(renter.page.getByRole("button", { name: "Tarik sengketa", exact: true })).toHaveCount(0);
  });

  test("ORDER-010 — submit eligible reviews both directions and enforce one-per-line", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    const vendor = await e2e.persona("vendorOwner");
    const vendorStore = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(vendorStore.storeId, {
      name: "Review Eligible Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkoutResult.orderId,
      paymentIntentId: checkoutResult.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "completed",
    });

    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await renter.page.getByRole("button", { name: "Beri ulasan", exact: true }).click();
    await renter.page.getByRole("button", { name: "Ketepatan sesuai deskripsi: 4", exact: true }).click();
    await renter.page.getByRole("button", { name: "Fungsi barang: 5", exact: true }).click();
    await renter.page.getByRole("button", { name: "Komunikasi toko: 5", exact: true }).click();
    await renter.page.getByPlaceholder("Komentar (opsional)").fill("A".repeat(2000));
    await renter.page.getByRole("button", { name: "Kirim ulasan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Terima kasih atas ulasannya.");
    await expect(renter.page.getByText("Ketepatan: ★★★★", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Beri ulasan", exact: true })).toHaveCount(0);

    await renter.page.reload();
    await expect(renter.page.getByText("Ketepatan: ★★★★", { exact: true })).toBeVisible();

    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await vendor.page.getByRole("button", { name: "Nilai penyewa", exact: true }).click();
    await vendor.page.getByRole("button", { name: "Penilaian: 4", exact: true }).click();
    await vendor.page.getByPlaceholder("Komentar (opsional)").fill("Penyewa kooperatif dan tepat waktu.");
    await vendor.page.getByRole("button", { name: "Kirim penilaian", exact: true }).click();
    await expect(vendor.page.locator("[data-sonner-toast]")).toContainText("Penilaian tersimpan.");
    await expect(vendor.page.getByText("★★★★", { exact: true })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Nilai penyewa", exact: true })).toHaveCount(0);

    const ineligibleItemId = await e2e.fixtures.createItem({ name: "Review Ineligible Camera", rentalPriceTier: TIER });
    const ineligibleSeeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId: ineligibleItemId, period: PERIOD });
    const ineligibleCheckout = await e2e.fixtures.checkoutCartForUser({ cartId: ineligibleSeeded.cartId, renterId: renter.userId });
    const ineligibleItem = await e2e.fixtures.getItemRouteData(ineligibleItemId);
    const ineligibleVendorId = await e2e.fixtures.getStoreOwnerId(ineligibleItem.storeId);
    await e2e.fixtures.advanceOrderLine({
      orderId: ineligibleCheckout.orderId,
      paymentIntentId: ineligibleCheckout.paymentIntentId,
      vendorUserId: ineligibleVendorId,
      to: "renting",
    });
    await renter.page.goto(`/orders/${ineligibleCheckout.orderId}`);
    await expect(renter.page.getByRole("button", { name: "Beri ulasan", exact: true })).toHaveCount(0);
    await expect(renter.page.getByText("Ulasan Anda", { exact: true })).toHaveCount(0);
  });

  test("ACCOUNT-001 — show account status and conditional verification/store links", async ({ e2e }) => {
    const unverified = await e2e.persona("renterAddressless");
    await unverified.page.goto("/account");
    await expect(unverified.page.getByRole("heading", { name: "Akun Saya" })).toBeVisible();
    await expect(unverified.page.getByText("Belum verifikasi", { exact: true }).first()).toBeVisible();
    await expect(unverified.page.getByText("Belum diajukan", { exact: true })).toBeVisible();
    await expect(unverified.page.getByText("Belum lengkap", { exact: true })).toBeVisible();
    await expect(unverified.page.getByRole("link", { name: "Verifikasi email", exact: true })).toBeVisible();
    await expect(unverified.page.getByRole("link", { name: "Verifikasi nomor telepon", exact: true })).toBeVisible();
    await expect(unverified.page.getByRole("link", { name: "Verifikasi identitas (KYC)", exact: true })).toBeVisible();
    await expect(unverified.page.getByRole("link", { name: "Buka toko", exact: true })).toBeVisible();

    const fullyVerified = await e2e.persona("renterReady");
    await fullyVerified.page.goto("/account");
    await expect(fullyVerified.page.getByText("Terverifikasi", { exact: true }).first()).toBeVisible();
    await expect(fullyVerified.page.getByText("Fully verified", { exact: true })).toBeVisible();
    await expect(fullyVerified.page.getByRole("link", { name: "Verifikasi email", exact: true })).toHaveCount(0);
    await expect(fullyVerified.page.getByRole("link", { name: "Verifikasi nomor telepon", exact: true })).toHaveCount(0);
    await expect(fullyVerified.page.getByRole("link", { name: "Verifikasi identitas (KYC)", exact: true })).toHaveCount(0);
    await expect(fullyVerified.page.getByRole("link", { name: "Buka toko", exact: true })).toBeVisible();

    const owner = await e2e.persona("vendorOwner");
    await owner.page.goto("/account");
    await expect(owner.page.getByRole("link", { name: "Kelola toko", exact: true })).toBeVisible();
    await expect(owner.page.getByRole("link", { name: "Buka toko", exact: true })).toHaveCount(0);
  });

  test("ACCOUNT-002 — request and complete development email verification", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");

    await renter.page.goto("/account/verify-email");
    await expect(renter.page.getByRole("heading", { name: "Verifikasi Email" })).toBeVisible();
    // Stored/displayed lowercased regardless of the mixed-case string used at signup.
    await expect(renter.page.getByText(`Kirim link verifikasi untuk ${renter.email.toLowerCase()}.`, { exact: true })).toBeVisible();
    await renter.page.getByRole("button", { name: "Kirim link verifikasi", exact: true }).click();
    await expect(renter.page.getByRole("button", { name: "Klik untuk verifikasi", exact: true })).toBeVisible();
    await renter.page.getByRole("button", { name: "Klik untuk verifikasi", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Email berhasil diverifikasi.");
    await expect(renter.page.getByText(`sudah terverifikasi.`)).toBeVisible();

    // Partial-verification checkpoint: email is done, phone/KYC are not yet.
    await renter.page.goto("/account");
    await expect(renter.page.getByRole("link", { name: "Verifikasi email", exact: true })).toHaveCount(0);
    await expect(renter.page.getByRole("link", { name: "Verifikasi nomor telepon", exact: true })).toBeVisible();
    await expect(renter.page.getByRole("link", { name: "Verifikasi identitas (KYC)", exact: true })).toBeVisible();
    await expect(renter.page.getByText("Belum lengkap", { exact: true })).toBeVisible();
  });

  test("ACCOUNT-003 — request and verify phone OTP with validation failures", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");

    await renter.page.goto("/account/verify-phone");
    await expect(renter.page.getByRole("heading", { name: "Verifikasi Nomor Telepon" })).toBeVisible();
    await renter.page.getByLabel("Nomor telepon").fill("123");
    await renter.page.getByRole("button", { name: "Kirim kode OTP", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "Nomor telepon tidak valid" })).toBeVisible();

    const phone = "081234567890";
    await renter.page.getByLabel("Nomor telepon").fill(phone);
    await renter.page.getByRole("button", { name: "Kirim kode OTP", exact: true }).click();
    await expect(renter.page.getByText(`kode OTP untuk ${phone}`, { exact: false })).toBeVisible();

    await renter.page.getByLabel("Kode OTP (6 digit)").fill("12");
    await renter.page.getByRole("button", { name: "Verifikasi", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "Kode OTP harus 6 digit" })).toBeVisible();

    await renter.page.getByLabel("Kode OTP (6 digit)").fill("000000");
    await renter.page.getByRole("button", { name: "Verifikasi", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toBeVisible();
    await expect(renter.page.getByRole("heading", { name: "Verifikasi Nomor Telepon" })).toBeVisible();

    const otp = renter.page.locator("strong.font-mono");
    const otpCode = (await otp.textContent())?.trim();
    if (!otpCode) throw new Error("Dev OTP code was not rendered.");
    await renter.page.getByLabel("Kode OTP (6 digit)").fill(otpCode);
    await renter.page.getByRole("button", { name: "Verifikasi", exact: true }).click();
    // Sonner prepends new toasts, so `.last()` in DOM order is not reliably the newest —
    // the still-dismissing "wrong code" toast from the previous attempt can outlive it.
    // Scope by content instead of position.
    await expect(
      renter.page.locator("[data-sonner-toast]").filter({ hasText: "Nomor telepon berhasil diverifikasi." }),
    ).toBeVisible();
    await expect(renter.page.getByText("sudah terverifikasi.", { exact: false })).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByText("sudah terverifikasi.", { exact: false })).toBeVisible();
  });

  test("ACCOUNT-004 — submit KYC and display pending, approved status", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");
    const admin = await e2e.persona("admin");

    await renter.page.goto("/account/verify-identity");
    await expect(renter.page.getByRole("heading", { name: "Verifikasi Identitas (KYC)" })).toBeVisible();
    await renter.page.getByRole("radio", { name: "KTP", exact: true }).click();
    await renter.page.getByLabel("Nomor identitas").fill("3271010101990001");
    await renter.page.getByLabel("Nama lengkap sesuai dokumen").fill("Renter Addressless E2E");
    await renter.page.getByLabel("URL foto/scan dokumen").fill("not-a-valid-url");
    await renter.page.getByRole("button", { name: "Ajukan verifikasi", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "URL dokumen tidak valid" })).toBeVisible();

    await renter.page.getByLabel("URL foto/scan dokumen").fill("https://example.test/e2e/ktp.jpg");
    await renter.page.getByRole("button", { name: "Ajukan verifikasi", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("menunggu review admin");
    await expect(renter.page.getByText("Identitas berhasil diajukan, menunggu review admin.", { exact: true }).first()).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByText("Status pengajuan identitas Anda", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("Menunggu review", { exact: true })).toBeVisible();

    const [kycRow] = await e2e.fixtures.listPendingKycFor(renter.userId);
    await e2e.fixtures.reviewKycAsAdmin(kycRow.id, admin.userId, { approve: true, note: "E2E approval" });

    await renter.page.reload();
    await expect(renter.page.getByText("Terverifikasi", { exact: true })).toBeVisible();
    await renter.page.goto("/account");
    await expect(renter.page.getByRole("link", { name: "Verifikasi identitas (KYC)", exact: true })).toHaveCount(0);
    await expect(renter.page.getByText("Fully verified", { exact: true })).toBeVisible();
  });

  test("ACCOUNT-005 — create, select default, and delete renter addresses", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");

    await renter.page.goto("/account/addresses");
    await expect(renter.page.getByRole("heading", { name: "Alamat Saya" })).toBeVisible();
    await expect(renter.page.getByText("Belum ada alamat tersimpan.", { exact: true })).toBeVisible();

    await renter.page.getByLabel("Label").fill("Rumah E2E");
    await renter.page.getByLabel("Alamat lengkap").fill("Jl. Testing No. 1");
    await renter.page.getByLabel("Kota").fill("Jakarta");
    await renter.page.getByLabel("Provinsi").fill("DKI Jakarta");
    await renter.page.getByLabel("Kode pos").fill("12345");
    await renter.page.getByLabel("Jadikan alamat utama").check();
    await renter.page.getByRole("button", { name: "Tambah alamat", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Alamat berhasil ditambahkan.");
    // The label and the "Utama" badge are sibling nodes in one container, so no element's
    // own text is exactly "Rumah E2E" alone — it reads "Rumah E2EUtama" concatenated.
    await expect(renter.page.getByText("Rumah E2E", { exact: false })).toBeVisible();
    await expect(renter.page.getByText("Utama", { exact: true })).toBeVisible();

    await renter.page.getByLabel("Label").fill("Kantor E2E");
    await renter.page.getByLabel("Alamat lengkap").fill("Jl. Kantor No. 2");
    await renter.page.getByLabel("Kota").fill("Bandung");
    await renter.page.getByLabel("Provinsi").fill("Jawa Barat");
    await renter.page.getByLabel("Kode pos").fill("40123");
    await renter.page.getByRole("button", { name: "Tambah alamat", exact: true }).click();
    await expect(renter.page.getByText("Kantor E2E", { exact: true })).toBeVisible();

    const addressPanelItemId = await e2e.fixtures.createItem({ name: "Address Panel Camera", rentalPriceTier: TIER });
    const addressPanelItem = await e2e.fixtures.getItemRouteData(addressPanelItemId);
    await renter.page.goto(`/items/${addressPanelItem.itemSlug}`);
    await expect(renter.page.getByText("Rumah E2E", { exact: true })).toBeVisible();

    await renter.page.goto("/account/addresses");
    await renter.page.getByRole("button", { name: "Hapus", exact: true }).first().click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Alamat dihapus.");
    await renter.page.reload();
    await expect(renter.page.getByRole("button", { name: "Hapus", exact: true })).toHaveCount(1);
    await renter.page.getByRole("button", { name: "Hapus", exact: true }).click();
    await renter.page.reload();
    await expect(renter.page.getByText("Belum ada alamat tersimpan.", { exact: true })).toBeVisible();
  });

  test("ACCOUNT-006 — create and delete bank accounts with validation and in-flight protection", async ({ e2e }) => {
    const renter = await e2e.persona("renterAddressless");

    await renter.page.goto("/account/bank-accounts");
    await expect(renter.page.getByRole("heading", { name: "Rekening Bank" })).toBeVisible();
    await expect(renter.page.getByText(/Belum ada rekening tersimpan/)).toBeVisible();

    await renter.page.getByLabel("Nama bank").fill("Bank E2E");
    await renter.page.getByLabel("Nomor rekening").fill("123");
    await renter.page.getByLabel("Nama pemilik rekening").fill("Renter Addressless E2E");
    await renter.page.getByRole("button", { name: "Tambah rekening", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "Nomor rekening terlalu pendek" })).toBeVisible();

    await renter.page.getByLabel("Nomor rekening").fill("1".repeat(25));
    await renter.page.getByRole("button", { name: "Tambah rekening", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "Nomor rekening terlalu panjang" })).toBeVisible();

    await renter.page.getByLabel("Nomor rekening").fill("12345abcde");
    await renter.page.getByRole("button", { name: "Tambah rekening", exact: true }).click();
    await expect(renter.page.getByRole("alert").filter({ hasText: "hanya boleh berisi angka" })).toBeVisible();

    await renter.page.getByLabel("Nomor rekening").fill("1234567890");
    await renter.page.getByRole("button", { name: "Tambah rekening", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("Rekening berhasil ditambahkan.");
    await expect(renter.page.getByText("Bank E2E", { exact: true })).toBeVisible();

    await renter.page.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(
      renter.page.locator("[data-sonner-toast]").filter({ hasText: "Rekening dihapus." }),
    ).toBeVisible();
    await renter.page.reload();
    await expect(renter.page.getByText(/Belum ada rekening tersimpan/)).toBeVisible();

    const owner = await e2e.persona("renterReady");
    const ownerBank = await e2e.fixtures.getBankInfoFor(owner.userId);
    await e2e.fixtures.creditBalance(owner.userId, 10_000n);
    await e2e.fixtures.requestWithdrawalFor({ userId: owner.userId, amount: 10_000n, bankInfoId: ownerBank.id });
    await owner.page.goto("/account/bank-accounts");
    await owner.page.getByRole("button", { name: "Hapus", exact: true }).first().click();
    await expect(owner.page.locator("[data-sonner-toast]")).toContainText("dipakai oleh penarikan dana");
    await owner.page.reload();
    await expect(owner.page.getByText(ownerBank.bankName, { exact: true })).toBeVisible();
  });

  test("ACCOUNT-007 — display balance, reserved funds, and blocking debt", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");
    await e2e.fixtures.zeroOutRenterBalance(renter.userId);
    await e2e.fixtures.creditBalance(renter.userId, 75_000n);
    await renter.page.goto("/account/balance");
    await expect(renter.page.getByRole("heading", { name: "Saldo & Tagihan" })).toBeVisible();
    await expect(renter.page.getByText(/Saldo bisa dipakai/)).toBeVisible();
    await expect(renter.page.getByText(/Rp\s75\.000/).first()).toBeVisible();
    await expect(renter.page.getByText("Ada tagihan tertunggak", { exact: false })).toHaveCount(0);
    await renter.page.getByRole("link", { name: "Tarik saldo", exact: true }).click();
    await expect(renter.page).toHaveURL(/\/account\/withdrawals$/);

    const debtor = await e2e.persona("renterDebtor");
    await debtor.page.goto("/account/balance");
    await expect(debtor.page.getByText(/Ada tagihan tertunggak: Rp/)).toBeVisible();
  });

  test("ACCOUNT-008 — request a renter withdrawal and exercise gating/history states", async ({ e2e }) => {
    const debtor = await e2e.persona("renterDebtor");
    await debtor.page.goto("/account/withdrawals");
    await expect(debtor.page.getByRole("heading", { name: "Penarikan Saldo" })).toBeVisible();
    await expect(debtor.page.getByText("Masih ada tagihan tertunggak", { exact: false })).toBeVisible();
    await expect(debtor.page.getByRole("button", { name: "Ajukan penarikan", exact: true })).toHaveCount(0);

    const addressless = await e2e.persona("renterAddressless");
    await addressless.page.goto("/account/withdrawals");
    await expect(addressless.page.getByText("Belum ada rekening tujuan.", { exact: false })).toBeVisible();
    await expect(addressless.page.getByRole("link", { name: "Tambahkan rekening", exact: true })).toBeVisible();

    const renter = await e2e.persona("renterReady");
    const bank = await e2e.fixtures.getBankInfoFor(renter.userId);
    // renterReady is shared across this whole file — ACCOUNT-006 leaves an in-flight
    // withdrawal against it to prove a referenced bank account can't be deleted. Resolve it
    // first so this test's "no balance yet" checkpoint isn't masked by that leftover.
    for (const withdrawal of await e2e.fixtures.listWithdrawalsFor(renter.userId)) {
      if (withdrawal.state === "pending" || withdrawal.state === "processing") {
        await e2e.fixtures.markWithdrawalPaidNow(withdrawal.id);
      }
    }
    await e2e.fixtures.zeroOutRenterBalance(renter.userId);

    await renter.page.goto("/account/withdrawals");
    await expect(renter.page.getByText("Belum ada saldo yang bisa ditarik.", { exact: true })).toBeVisible();

    await e2e.fixtures.creditBalance(renter.userId, 200_000n);
    await renter.page.reload();
    await renter.page.getByPlaceholder("100000").fill("50000");
    await renter.page.locator("select").selectOption(bank.id);
    await renter.page.getByRole("button", { name: "Ajukan penarikan", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("diajukan.");
    await expect(renter.page.getByText("Menunggu diproses", { exact: true })).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByText("Masih ada penarikan yang sedang diproses.", { exact: false })).toBeVisible();

    const [pending] = await e2e.fixtures.listWithdrawalsFor(renter.userId);
    await e2e.fixtures.markWithdrawalPaidNow(pending.id);
    await renter.page.reload();
    await expect(renter.page.getByText("Sudah ditransfer", { exact: true }).first()).toBeVisible();
    await expect(renter.page.getByRole("button", { name: "Ajukan penarikan", exact: true })).toBeVisible();
  });

  test("ACCOUNT-009 — read, mark, and navigate notifications", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    await e2e.fixtures.createNotificationFor({
      recipientId: renter.userId,
      subject: "Pesanan Anda dikonfirmasi",
      message: "Toko sudah mengonfirmasi pesanan Anda.",
    });
    await e2e.fixtures.createNotificationFor({
      recipientId: renter.userId,
      subject: "Info notifikasi biasa",
      message: "Ini notifikasi tanpa tautan.",
    });

    await renter.page.goto("/account/notifications");
    await expect(renter.page.getByRole("heading", { name: "Notifikasi" })).toBeVisible();
    await expect(renter.page.getByText("Pesanan Anda dikonfirmasi", { exact: true })).toBeVisible();
    await expect(renter.page.getByRole("button", { name: /Tandai semua dibaca/ })).toBeVisible();

    await renter.page
      .locator("[data-slot=card]", { hasText: "Info notifikasi biasa" })
      .getByRole("button", { name: "Tandai dibaca", exact: true })
      .click();
    await expect(
      renter.page
        .locator("[data-slot=card]", { hasText: "Info notifikasi biasa" })
        .getByRole("button", { name: "Tandai dibaca", exact: true }),
    ).toHaveCount(0);

    await renter.page.getByRole("button", { name: /Tandai semua dibaca/ }).click();
    await expect(renter.page.locator("[data-sonner-toast]")).toContainText("notifikasi ditandai dibaca");
    await expect(renter.page.getByRole("button", { name: /Tandai semua dibaca/ })).toHaveCount(0);
    await expect(renter.page.getByRole("button", { name: "Tandai dibaca", exact: true })).toHaveCount(0);
  });
});
