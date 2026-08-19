import { test, expect } from "./fixtures";

test.describe.configure({ mode: "serial" });

const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-03-10T03:00:00.000Z"),
  end: new Date("2030-03-12T03:00:00.000Z"),
};

test.describe("Guide — vendor and admin surfaces (G5)", () => {
  test("GUIDE-018 — the toggle reaches vendor pages through OperatorNav, not just SiteHeader", async ({
    e2e,
  }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Guide Confirm Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);

    // Before the toggle exists in reach here, this was only settable by first visiting a
    // (public)/(renter) page — `GuideProvider`'s own state (localStorage) is app-wide, so once
    // reachable it applies immediately without a vendor-side page reload trick.
    await vendor.page.goto(`/vendor/orders/${orderLineId}`);
    await expect(vendor.page.locator('[data-guide-entry="order.vendor-confirmed-forfeiture"]')).toHaveCount(0);

    await vendor.page.getByRole("switch", { name: "Panduan Portofolio" }).click();
    await expect(vendor.page.locator('[data-guide-entry="order.vendor-confirmed-forfeiture"]')).toBeVisible();
  });

  test("GUIDE-019 — confirming an order surfaces why it changes the cancellation forfeiture rule", async ({
    e2e,
  }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Guide Forfeiture Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });
    const orderLineId = await e2e.fixtures.getOrderLineId(checkout.orderId, itemId);

    await vendor.page.goto(`/vendor/orders/${orderLineId}?guide=on`);
    const callout = vendor.page.locator('[data-guide-entry="order.vendor-confirmed-forfeiture"]');
    await callout.getByRole("button", { name: "Lihat detail teknis" }).click();
    // The desktop trigger opens a portalled Popover — its content renders outside the
    // `[data-guide-entry]` span, so the citation has to be searched for at the page level.
    await expect(vendor.page.getByText("src/modules/order/policy.ts", { exact: false })).toBeVisible();

    // The anchor wraps ONLY "Konfirmasi" — "Tolak" (100% refund, no forfeiture rule) sits
    // outside it, in the same row.
    await expect(callout.getByRole("button", { name: "Konfirmasi", exact: true })).toBeVisible();
    await expect(vendor.page.getByRole("button", { name: "Tolak", exact: true })).toBeVisible();
    await expect(callout.getByRole("button", { name: "Tolak", exact: true })).toHaveCount(0);
  });

  test("GUIDE-020 — inspecting a renting order surfaces why it stops short of completing it", async ({
    e2e,
  }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Guide Inspect Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    const { orderLineId } = await e2e.fixtures.advanceOrderLine({
      orderId: checkout.orderId,
      paymentIntentId: checkout.paymentIntentId,
      vendorUserId: vendor.userId,
      to: "renting",
    });

    await vendor.page.goto(`/vendor/orders/${orderLineId}?guide=on`);
    const callout = vendor.page.locator('[data-guide-entry="order.two-phase-settlement"]');
    await expect(callout.getByRole("button", { name: "Periksa & selesaikan" })).toBeVisible();
    await callout.getByRole("button", { name: "Lihat detail teknis" }).click();
    await expect(vendor.page.getByText("src/modules/order/service.ts", { exact: false })).toBeVisible();
  });

  test("GUIDE-021 — the admin order list explains its aggregated status badge, not a per-line one", async ({
    e2e,
  }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Guide Aggregate Camera",
      rentalPriceTier: TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    await admin.page.goto("/admin/orders?guide=on");
    const callout = admin.page.locator('[data-guide-entry="order.status-aggregation"]').first();
    await expect(callout).toBeVisible();
    await callout.getByRole("button", { name: "Lihat detail teknis" }).click();
    // Not "AGGREGATE_PRIORITY" alone — it appears in both the prose and the citation note,
    // a strict-mode ambiguity. The citation path is unique.
    await expect(admin.page.getByText("src/modules/order/policy.ts", { exact: false })).toBeVisible();
  });

  test("GUIDE-022 — resolving a dispute explains the two funding sources and why it settles the line directly", async ({
    e2e,
  }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Guide Dispute Camera",
      deposit: 10_000n,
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
    const opened = await e2e.fixtures.openDisputeFor({
      orderLineId: advance.orderLineId,
      openedByUserId: renter.userId,
      reason: "Guide dispute reason",
      claimAmount: 5_000n,
    });

    await admin.page.goto(`/admin/disputes/${opened.disputeId}?guide=on`);

    const awardsCallout = admin.page.locator('[data-guide-entry="dispute.two-funding-sources"]');
    await expect(awardsCallout.getByLabel("Ganti rugi ke vendor (dari deposit)")).toBeVisible();
    await awardsCallout.getByRole("button", { name: "Lihat detail teknis" }).click();
    await expect(admin.page.getByText("computeDepositSplit", { exact: false })).toBeVisible();

    const resolveCallout = admin.page.locator('[data-guide-entry="dispute.settles-line-directly"]');
    await expect(resolveCallout.getByRole("button", { name: "Selesaikan dispute" })).toBeVisible();
    await resolveCallout.getByRole("button", { name: "Lihat detail teknis" }).click();
    // Both callouts' popovers are open at once at this point (the first click never closed
    // the other), and both cite `dispute/service.ts` — the line range picks out this one.
    await expect(admin.page.getByText("service.ts:349-367", { exact: false })).toBeVisible();
  });

  test("GUIDE-023 — the withdrawal request callout only appears for vendors, never on the renter's own withdrawal page", async ({
    e2e,
  }) => {
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    // The submit button (and its anchor) only render once a bank account exists and there is
    // balance to withdraw — see `WithdrawalManager`'s branching.
    await e2e.fixtures.createBankInfo(vendor.userId);
    await e2e.fixtures.creditVendorAvailable(store.storeId, 200_000n);

    await vendor.page.goto("/vendor/withdrawals?guide=on");
    await expect(vendor.page.locator('[data-guide-entry="withdrawal.balance-check-write"]')).toBeVisible();

    // `WithdrawalManager` is the SAME component on both routes — the anchor is gated on
    // `scope === "vendor"` inside it, not on the route, so this is the regression that
    // actually matters: a renter must never see vendor/admin-scoped guide content. Give the
    // renter a bank account and balance too, so the submit button genuinely renders here and
    // this is a real absence check, not just an empty-state page with nothing to find.
    await e2e.fixtures.createBankInfo(renter.userId);
    await e2e.fixtures.creditBalance(renter.userId, 200_000n);
    await renter.page.goto("/account/withdrawals?guide=on");
    await expect(renter.page.getByRole("button", { name: "Ajukan penarikan" })).toBeVisible();
    await expect(renter.page.locator('[data-guide-entry="withdrawal.balance-check-write"]')).toHaveCount(0);
  });

  test("GUIDE-024 — the admin's settle/fail buttons explain why an admin identity is re-verified", async ({
    e2e,
  }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const bankInfoId = await e2e.fixtures.createBankInfo(vendor.userId);

    await e2e.fixtures.creditVendorAvailable(store.storeId, 300_000n);
    await e2e.fixtures.requestVendorWithdrawalFor({
      storeId: store.storeId,
      userId: vendor.userId,
      amount: 100_000n,
      bankInfoId,
    });

    await admin.page.goto("/admin/withdrawals?guide=on");
    const callout = admin.page.locator('[data-guide-entry="withdrawal.admin-actor-provenance"]').first();
    await expect(callout.getByRole("button", { name: "Tandai lunas" })).toBeVisible();
    await expect(callout.getByRole("button", { name: "Tandai gagal" })).toBeVisible();
    await callout.getByRole("button", { name: "Lihat detail teknis" }).click();
    // Not "assertActorMaySettle" alone — it appears in both the prose and the citation note.
    await expect(admin.page.getByText("src/modules/withdrawal/service.ts", { exact: false })).toBeVisible();
  });

  test("GUIDE-025 — admin/users explains the last-admin guard and ban's session sweep; the background reconcile job is panel-only", async ({
    e2e,
  }) => {
    const admin = await e2e.persona("admin");

    await admin.page.goto("/admin/users?guide=on");
    await expect(admin.page.locator('[data-guide-entry="identity.last-admin-guard"]')).toBeVisible();
    const banCallout = admin.page.locator('[data-guide-entry="identity.ban-session-revocation"]');
    await expect(banCallout).toBeVisible();
    await banCallout.getByRole("button", { name: "Lihat detail teknis" }).click();
    // The bare path is ambiguous here — this entry cites `identity/service.ts` twice (banUser
    // and unbanUser); the line range disambiguates to the specific citation.
    await expect(admin.page.getByText("service.ts:243-273", { exact: false })).toBeVisible();

    // `withdrawal.mock-provider-trap` explains a background job with no on-page trigger — it
    // has no `anchor`, so it must never show up as an inline callout, only in the panel.
    await admin.page.goto("/admin/withdrawals?guide=on");
    await expect(admin.page.locator('[data-guide-entry="withdrawal.mock-provider-trap"]')).toHaveCount(0);
    await admin.page.getByRole("button", { name: /^Di balik layar/ }).click();
    const dialog = admin.page.getByRole("dialog", { name: "Di balik layar halaman ini" });
    await expect(dialog.getByText("penarikan yang 'diam' selama berjam-jam", { exact: false })).toBeVisible();
    await expect(dialog.getByText("Tanpa penanda di halaman ini").first()).toBeVisible();
  });
});
