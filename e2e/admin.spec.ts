import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { E2E_PASSWORD } from "./support/personas";

const TIER = { minDurationHours: 24, maxDurationHours: 168, pricePerUnit: 100_000n };
const PERIOD = {
  start: new Date("2030-03-10T03:00:00.000Z"),
  end: new Date("2030-03-12T03:00:00.000Z"),
};
const HUNDRED_PERCENT_TIER = [
  { minHoursBeforeStart: 168, refundPercent: 100 },
  { minHoursBeforeStart: 0, refundPercent: 0 },
];

/** Same hydration-race-safe helper as e2e/order-account.spec.ts and e2e/vendor.spec.ts. */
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

test.describe("Task 6 — Admin", () => {
  test("ADMIN-001 — admit only administrators to the admin dashboard and attention links", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/dashboard");
    await expect(admin.page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    await expect(admin.page.getByText("Order aktif", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("Dispute terbuka", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("Withdrawal menunggu", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("GMV kasar (30 hari)", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("GMV kasar (sepanjang waktu)", { exact: true })).toBeVisible();

    // Attention links are scoped query filters, not raw counts.
    await admin.page.getByText("Dispute terbuka", { exact: true }).click();
    await expect(admin.page).toHaveURL(/\/admin\/disputes\?state=open$/);
    await admin.page.goto("/admin/dashboard");
    await admin.page.getByText("Withdrawal menunggu", { exact: true }).click();
    await expect(admin.page).toHaveURL(/\/admin\/withdrawals\?state=pending$/);

    // A fresh order line drives one status card into existence, and clicking it filters correctly.
    const renter = await e2e.persona("renterReady");
    const itemId = await e2e.fixtures.createItem({ name: "Dashboard Attention Order", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    await admin.page.goto("/admin/dashboard");
    await admin.page.getByText("Menunggu konfirmasi toko", { exact: true }).click();
    await expect(admin.page).toHaveURL(/\/admin\/orders\?status=awaitingConfirmation$/);
    await expect(admin.page.getByText("Dashboard Attention Order", { exact: true })).toBeVisible();

    // Non-admin users are redirected and see no admin data.
    await renter.page.goto("/admin/dashboard");
    await expect(renter.page).not.toHaveURL(/\/admin\//);
    await expect(renter.page.getByText("GMV kasar", { exact: false })).toHaveCount(0);

    const vendor = await e2e.persona("vendorOwner");
    await vendor.page.goto("/admin/dashboard");
    await expect(vendor.page).not.toHaveURL(/\/admin\//);
  });

  test("ADMIN-002 — review pending KYC and update renter verification status", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const renter = await e2e.persona("renterAddressless");

    await e2e.fixtures.submitKycFor(renter.userId, {
      type: "ktp",
      number: "3271010101990099",
      fullName: "Admin KYC Approve E2E",
      documentUrl: "https://example.test/e2e/admin-kyc-approve.jpg",
    });

    const rejectRenterId = await e2e.fixtures.createUser();
    await e2e.fixtures.submitKycFor(rejectRenterId, {
      type: "ktp",
      number: "3271010101990098",
      fullName: "Admin KYC Reject E2E",
      documentUrl: "https://example.test/e2e/admin-kyc-reject.jpg",
    });

    await admin.page.goto("/admin/kyc");
    await expect(admin.page.getByRole("heading", { name: "Verifikasi KYC", exact: true })).toBeVisible();
    // The queue shows the account's own name, not the submitted identification full name —
    // scope by the (genuinely unique) identification number instead.
    await expect(admin.page.getByText("KTP · 3271010101990099", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("KTP · 3271010101990098", { exact: true })).toBeVisible();

    const approveCard = admin.page.getByText("KTP · 3271010101990099", { exact: true }).locator("..");
    await approveCard.getByPlaceholder("Catatan (opsional)").fill("Dokumen jelas, disetujui.");
    await approveCard.getByRole("button", { name: "Setujui", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "KYC disetujui." })).toBeVisible();
    await expect(admin.page.getByText("KTP · 3271010101990099", { exact: true })).toHaveCount(0);

    const rejectCard = admin.page.getByText("KTP · 3271010101990098", { exact: true }).locator("..");
    await rejectCard.getByPlaceholder("Catatan (opsional)").fill("Foto buram, tolak dulu.");
    await rejectCard.getByRole("button", { name: "Tolak", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "KYC ditolak." })).toBeVisible();
    await expect(admin.page.getByText("KTP · 3271010101990098", { exact: true })).toHaveCount(0);

    await renter.page.goto("/account");
    await expect(renter.page.getByText("Terverifikasi", { exact: true }).first()).toBeVisible();
  });

  test("ADMIN-003 — moderate an item by unpublishing it", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const publishedItemId = await e2e.fixtures.createItem({
      name: "Admin Moderation Camera",
      rentalPriceTier: TIER,
    });
    const draftItemId = await e2e.fixtures.createItem({ name: "Admin Moderation Draft" });
    await e2e.fixtures.setItemPublished(draftItemId, false);
    const publishedRoute = await e2e.fixtures.getItemRouteData(publishedItemId);

    await admin.page.goto("/admin/items");
    await expect(admin.page.getByRole("heading", { name: "Item", exact: true })).toBeVisible();
    await expect(admin.page.getByText("Admin Moderation Camera", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("Admin Moderation Draft", { exact: true })).toBeVisible();

    await admin.page.goto(`/items/${publishedRoute.itemSlug}`);
    await expect(admin.page.getByRole("heading", { name: "Admin Moderation Camera" })).toBeVisible();

    await admin.page.goto("/admin/items");
    const publishedCard = admin.page.locator("text=Admin Moderation Camera").locator("..").locator("..");
    await publishedCard.getByRole("button", { name: "Unpublish", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Item diturunkan dari katalog." })).toBeVisible();
    await expect(publishedCard.getByRole("button", { name: "Unpublish", exact: true })).toHaveCount(0);

    // No longer public — real 404 status (Task 7 root-cause fix: `items/[slug]` used to
    // inherit `(public)/loading.tsx`'s Suspense boundary, which committed a 200 status via
    // streaming before the page body's own `notFound()` ran; it now lives outside the
    // `(grid)` route group that owns that skeleton, so the check resolves before anything
    // streams — see `src/app/(public)/(grid)/loading.tsx`).
    const response = await admin.page.goto(`/items/${publishedRoute.itemSlug}`);
    expect(response?.status()).toBe(404);
    await expect(admin.page.getByText("This page could not be found.", { exact: true })).toBeVisible();
    await expect(admin.page.getByRole("heading", { name: "Admin Moderation Camera" })).toHaveCount(0);
  });

  test("ADMIN-004 — promote and demote a user with confirmation", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const targetId = await e2e.fixtures.createUser();
    const email = await e2e.fixtures.getUserEmailFor(targetId);

    await admin.page.goto("/admin/users");
    await expect(admin.page.getByRole("heading", { name: "Pengguna", exact: true })).toBeVisible();

    // Cancelled confirmation performs no mutation.
    await admin.page.locator("#role-email").fill(email);
    await admin.page.locator("#role-select").selectOption("admin");
    admin.page.once("dialog", (dialog) => dialog.dismiss());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]")).toHaveCount(0);

    // Accepted promotion.
    admin.page.once("dialog", (dialog) => dialog.accept());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Peran diubah menjadi admin." })).toBeVisible();

    // Accepted demotion back.
    await admin.page.locator("#role-email").fill(email);
    await admin.page.locator("#role-select").selectOption("user");
    admin.page.once("dialog", (dialog) => dialog.accept());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Peran diubah menjadi user." })).toBeVisible();
  });

  test("ADMIN-005 — reject invalid role changes and protect the last administrator", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/users");

    // Unknown email.
    await admin.page.locator("#role-email").fill("no-such-user@renthub-e2e.local");
    await admin.page.locator("#role-select").selectOption("admin");
    admin.page.once("dialog", (dialog) => dialog.accept());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Tidak ditemukan pengguna dengan email" }),
    ).toBeVisible();

    // Same-role no-op: target already "user".
    const targetId = await e2e.fixtures.createUser();
    const email = await e2e.fixtures.getUserEmailFor(targetId);
    await admin.page.locator("#role-email").fill(email);
    await admin.page.locator("#role-select").selectOption("user");
    admin.page.once("dialog", (dialog) => dialog.accept());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "sudah berperan 'user'" }),
    ).toBeVisible();

    // Last-admin protection: demoting the sole admin is rejected, never mutated — safe to run
    // against the shared `admin` persona because a rejection is guaranteed to leave it intact.
    await admin.page.locator("#role-email").fill(admin.email);
    await admin.page.locator("#role-select").selectOption("user");
    admin.page.once("dialog", (dialog) => dialog.accept());
    await admin.page.getByRole("button", { name: "Ubah peran", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Tidak bisa mem-ban admin terakhir" }),
    ).toBeVisible();

    // The form remains usable after every failure.
    await expect(admin.page.getByRole("button", { name: "Ubah peran", exact: true })).toBeEnabled();
  });

  test("ADMIN-006 — ban a user, validate the form, and observe session revocation", async ({ e2e, browser, baseURL }) => {
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/users");

    // Blank reason.
    await admin.page.locator("#email").fill("someone@renthub-e2e.local");
    await admin.page.locator("#reason").fill("");
    await admin.page.getByRole("button", { name: "Ban pengguna", exact: true }).click();
    await expect(admin.page.getByRole("alert").filter({ hasText: "Alasan wajib diisi" })).toBeVisible();

    // Unknown email, valid reason.
    await admin.page.locator("#email").fill("no-such-user@renthub-e2e.local");
    await admin.page.locator("#reason").fill("Pelanggaran kebijakan");
    await admin.page.getByRole("button", { name: "Ban pengguna", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Tidak ditemukan pengguna dengan email" }),
    ).toBeVisible();

    // A genuinely live session is needed to observe revocation — sign up fresh rather than
    // reusing a shared persona another spec file might depend on staying unbanned.
    const targetEmail = `admin-ban-target-${Date.now()}@renthub-e2e.local`;
    const targetContext = await browser.newContext({ baseURL, locale: "id-ID", timezoneId: "Asia/Jakarta" });
    try {
      const signUpResponse = await targetContext.request.post("/api/auth/sign-up/email", {
        data: { name: "Ban Target E2E", email: targetEmail, password: E2E_PASSWORD },
        headers: { Origin: baseURL ?? "", "X-Forwarded-For": "127.0.0.50" },
      });
      expect(signUpResponse.ok()).toBe(true);
      await e2e.fixtures.findUserIdByEmail(targetEmail);

      const targetPage = await targetContext.newPage();
      await targetPage.goto("/account");
      await expect(targetPage.getByRole("heading", { name: "Akun Saya" })).toBeVisible();

      await admin.page.locator("#email").fill(targetEmail);
      await admin.page.locator("#reason").fill("Pelanggaran kebijakan platform");
      await admin.page.getByRole("button", { name: "Ban pengguna", exact: true }).click();
      await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Pengguna diban." })).toBeVisible();

      await targetPage.reload();
      await expect(targetPage).toHaveURL(/\/sign-in$/);

      // Admin remains able to use admin routes.
      await admin.page.goto("/admin/dashboard");
      await expect(admin.page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    } finally {
      await targetContext.close();
    }
  });

  test("ADMIN-007 — create a scoped promotion, apply it, then deactivate it", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const renter = await e2e.persona("renterReady");
    const itemId = await e2e.fixtures.createItem({ name: "Promo Eligible Camera", rentalPriceTier: TIER });
    const code = `ADMINPROMO${Date.now()}`;

    await admin.page.goto("/admin/promos");
    await expect(admin.page.getByRole("heading", { name: "Promo", exact: true })).toBeVisible();
    await admin.page.locator("#code").fill(code);
    await admin.page.locator("#value").fill("15");
    await admin.page.locator("#type").selectOption("percent");
    await admin.page.locator("#scope").selectOption("all");
    await admin.page.locator("#status").selectOption("active");
    await fillDateTimeLocalFields(admin.page, [
      ["Mulai", "2020-01-01T00:00"],
      ["Berakhir", "2035-01-01T00:00"],
    ]);
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Promo dibuat." })).toBeVisible();
    await expect(admin.page.getByText(code, { exact: true })).toBeVisible();

    await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    await renter.page.goto("/cart");
    await renter.page.getByLabel("Kode promo").fill(code);
    await renter.page.getByRole("button", { name: "Pakai", exact: true }).click();
    await expect(renter.page.locator("[data-sonner-toast]").filter({ hasText: "Promo diterapkan" })).toBeVisible();
    await expect(renter.page.getByText(code, { exact: true })).toBeVisible();

    await admin.page.goto("/admin/promos");
    const promoCard = admin.page.locator(`text=${code}`).locator("..").locator("..");
    await promoCard.getByRole("button", { name: "Nonaktifkan", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Promo dinonaktifkan." })).toBeVisible();
    await expect(promoCard.getByRole("button", { name: "Nonaktifkan", exact: true })).toHaveCount(0);
  });

  test("ADMIN-008 — reject invalid, duplicate, and targetless promotion definitions", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/promos");

    // Missing required fields.
    await admin.page.locator("#code").fill("");
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(admin.page.getByRole("alert").filter({ hasText: "Kode wajib diisi" })).toBeVisible();

    // Invalid numeric value.
    await admin.page.locator("#code").fill(`INVALIDVALUE${Date.now()}`);
    await admin.page.locator("#value").fill("abc");
    await fillDateTimeLocalFields(admin.page, [
      ["Mulai", "2020-01-01T00:00"],
      ["Berakhir", "2035-01-01T00:00"],
    ]);
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(admin.page.getByRole("alert").filter({ hasText: "Harus angka bulat" })).toBeVisible();

    // Store scope without a selected store.
    await admin.page.locator("#value").fill("10");
    await admin.page.locator("#scope").selectOption("store");
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Pilih minimal satu toko untuk scope 'store'" }),
    ).toBeVisible();

    // Duplicate code.
    const dupeCode = `DUPECODE${Date.now()}`;
    await e2e.fixtures.createPromoCode({ code: dupeCode });
    await admin.page.locator("#scope").selectOption("all");
    await admin.page.locator("#code").fill(dupeCode);
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Promo code already exists" }),
    ).toBeVisible();

    // Corrected input succeeds.
    await admin.page.locator("#code").fill(`FIXEDCODE${Date.now()}`);
    await admin.page.getByRole("button", { name: "Buat promo", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Promo dibuat." })).toBeVisible();
  });

  test("ADMIN-009 — create, edit, and delete categories and subcategories", async ({ e2e }, testInfo) => {
    testInfo.setTimeout(60_000);
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    await admin.page.goto("/admin/categories");
    await expect(admin.page.getByRole("heading", { name: "Kategori", exact: true })).toBeVisible();

    // `CategoryList` renders each category name as `<span class="font-medium">` — scoped to
    // that tag throughout this test, since a plain text match also matches the SAME name's
    // `<option>` in the subcategory form's category `<select>` on this same page.
    const categorySpan = (name: string) => admin.page.locator("span.font-medium").getByText(name, { exact: true });

    const categoryName = `Admin Category ${Date.now()}`;
    await admin.page.locator("#category-name").fill(categoryName);
    await admin.page.getByRole("button", { name: "Tambah kategori", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Kategori dibuat." })).toBeVisible();
    await expect(categorySpan(categoryName)).toBeVisible();

    await admin.page.locator("#subcategory-category").selectOption({ label: categoryName });
    const subcategoryName = `Admin Subcategory ${Date.now()}`;
    await admin.page.locator("#subcategory-name").fill(subcategoryName);
    await admin.page.getByRole("button", { name: "Tambah sub-kategori", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Sub-kategori dibuat." })).toBeVisible();
    // The name and slug share one text node (`{sub.name} <span>/{sub.slug}</span>`), so no
    // element's exact text is the name alone.
    await expect(admin.page.getByText(subcategoryName, { exact: false })).toBeVisible();

    // New taxonomy is selectable in the vendor item wizard. Same hydration race as
    // `fillDateTimeLocalFields` elsewhere: a selection landing before hydration commits is
    // silently reverted, so retry until the Sub-kategori option list actually reflects it.
    await vendor.page.goto("/vendor/items/new");
    await expect(async () => {
      await vendor.page.getByLabel("Kategori", { exact: true }).selectOption({ label: categoryName });
      await expect(vendor.page.getByLabel("Sub-kategori").locator("option", { hasText: subcategoryName })).toHaveCount(1);
    }).toPass({ timeout: 15_000 });

    // Edit the category name. `cat.name` sits in `<span>` -> `<div flex items-center gap-2>` ->
    // `<div flex items-center justify-between>`, which is the row that also holds the Edit/Hapus
    // buttons as a sibling `<div>` — two levels up from the name, not one.
    await admin.page.goto("/admin/categories");
    const editedCategoryName = `${categoryName} Edited`;
    await categorySpan(categoryName).locator("../..").getByRole("button", { name: "Edit", exact: true }).click();
    // Editing swaps the name `<span>` for a bare `<input>` (no id) — a locator built from that
    // span can never resolve again once it's gone, so re-anchor on the edit input itself (the
    // only unlabelled TEXT input on this page besides the two named create-form fields —
    // `OperatorNav`'s `GuideToggle` also renders an unlabelled `#guide-toggle` checkbox input
    // here now, G5, hence excluding it explicitly rather than just the two named fields).
    const editInput = admin.page.locator("input:not(#category-name):not(#subcategory-name):not(#guide-toggle)");
    await editInput.fill(editedCategoryName);
    await admin.page.getByRole("button", { name: "Simpan", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Nama diperbarui." })).toBeVisible();
    await expect(categorySpan(editedCategoryName)).toBeVisible();

    // Referenced deletion is rejected: a real item uses this taxonomy.
    const taxo = await e2e.fixtures.createTaxonomy();
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    await e2e.fixtures.createDraftItem({
      storeId: store.storeId,
      vendorUserId: vendor.userId,
      taxonomy: { subcategoryId: taxo.subcategoryId, unitId: taxo.unitId, policyId: taxo.policyId },
    });
    await admin.page.goto("/admin/categories");
    await categorySpan(taxo.categoryName).locator("../..").getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "masih dipakai oleh item" }),
    ).toBeVisible();
    await expect(categorySpan(taxo.categoryName)).toBeVisible();

    // Unreferenced deletion succeeds.
    await categorySpan(editedCategoryName).locator("../..").getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Kategori dihapus." })).toBeVisible();
    await expect(admin.page.getByText(editedCategoryName, { exact: true })).toHaveCount(0);
  });

  test("ADMIN-010 — create, edit, and delete units used by item forms", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    await admin.page.goto("/admin/units");
    await expect(admin.page.getByRole("heading", { name: "Satuan Sewa", exact: true })).toBeVisible();

    const unitName = `Admin Unit ${Date.now()}`;
    await admin.page.locator("#unit-name").fill(unitName);
    await admin.page.getByRole("button", { name: "Tambah satuan", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Satuan dibuat." })).toBeVisible();
    await expect(admin.page.getByText(unitName, { exact: true })).toBeVisible();

    await vendor.page.goto("/vendor/items/new");
    await expect(vendor.page.getByLabel("Satuan").locator("option", { hasText: unitName })).toHaveCount(1);

    await admin.page.getByText(unitName, { exact: true }).locator("..").getByRole("button", { name: "Edit", exact: true }).click();
    const editedUnitName = `${unitName} Edited`;
    // Editing swaps the name `<span>` for a bare `<input>` (no id) — a locator built from that
    // span can never resolve again once it's gone (same issue as the category edit above), so
    // re-anchor on the edit input itself instead of the now-vanished name span's row. Also
    // excludes `#guide-toggle` (G5's `OperatorNav` addition) for the same reason as that one.
    await admin.page.locator("input:not(#unit-name):not(#guide-toggle)").fill(editedUnitName);
    await admin.page.getByRole("button", { name: "Simpan", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Satuan diperbarui." })).toBeVisible();
    await expect(admin.page.getByText(editedUnitName, { exact: true })).toBeVisible();

    // Referenced deletion is rejected.
    const taxo = await e2e.fixtures.createTaxonomy();
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    await e2e.fixtures.createDraftItem({
      storeId: store.storeId,
      vendorUserId: vendor.userId,
      taxonomy: { subcategoryId: taxo.subcategoryId, unitId: taxo.unitId, policyId: taxo.policyId },
    });
    await admin.page.reload();
    await admin.page
      .locator(`text=${taxo.unitName}`)
      .locator("..")
      .getByRole("button", { name: "Hapus", exact: true })
      .click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "masih dipakai oleh item" })).toBeVisible();

    // Unreferenced deletion succeeds; no success toast is shown for unit delete (as implemented).
    await admin.page
      .locator(`text=${editedUnitName}`)
      .locator("..")
      .getByRole("button", { name: "Hapus", exact: true })
      .click();
    await expect(admin.page.getByText(editedUnitName, { exact: true })).toHaveCount(0);
  });

  test("ADMIN-011 — manage cancellation policies and refund tiers", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    await admin.page.goto("/admin/cancellation-policies");
    await expect(admin.page.getByRole("heading", { name: "Kebijakan Pembatalan", exact: true })).toBeVisible();

    // `PolicyList` renders each policy name as `<span class="font-medium">` — scoped to that
    // tag, since a plain text match also matches the SAME name's `<option>` in the tier form's
    // policy `<select>` on this same page.
    const policySpan = (name: string) => admin.page.locator("span.font-medium").getByText(name, { exact: true });

    const policyName = `Admin Policy ${Date.now()}`;
    await admin.page.locator("#policy-name").fill(policyName);
    await admin.page.locator("#policy-type").selectOption("immediate_7_days");
    await admin.page.getByRole("button", { name: "Buat kebijakan", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Kebijakan dibuat. Tambahkan tier di bawah." }),
    ).toBeVisible();
    await expect(policySpan(policyName)).toBeVisible();

    await admin.page.locator("#tier-policy").selectOption({ label: policyName });
    await admin.page.locator("#tier-hours").fill("168");
    await admin.page.locator("#tier-refund").fill("100");
    await admin.page.getByRole("button", { name: "Tambah tier", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Tier ditambahkan." })).toBeVisible();
    await expect(admin.page.getByText("≥ 168 jam sebelum mulai", { exact: true })).toBeVisible();

    // Referenced-policy deletion is rejected: a real item uses this taxonomy's policy.
    const taxo = await e2e.fixtures.createTaxonomy();
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    await e2e.fixtures.createDraftItem({
      storeId: store.storeId,
      vendorUserId: vendor.userId,
      taxonomy: { subcategoryId: taxo.subcategoryId, unitId: taxo.unitId, policyId: taxo.policyId },
    });
    // The taxonomy above was created entirely through fixtures, server-side — `admin.page`
    // never saw it until reloaded.
    await admin.page.reload();
    // Two levels up from the name span reaches the row that also holds the Edit/Hapus buttons.
    const referencedPolicyRow = policySpan(taxo.policyName).locator("../..");
    await referencedPolicyRow.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "masih dipakai oleh item" }),
    ).toBeVisible();
    await expect(policySpan(taxo.policyName)).toBeVisible();

    // Renter cancellation preview reflects the configured policy's refund percentage.
    const itemId = await e2e.fixtures.createItem({
      name: "Cancellation Preview Camera",
      deposit: 20_000n,
      rentalPriceTier: TIER,
      cancellationPolicyTiers: HUNDRED_PERCENT_TIER,
    });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkoutResult = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkoutResult.paymentIntentId });
    await renter.page.goto(`/orders/${checkoutResult.orderId}`);
    await renter.page.getByRole("button", { name: "Batalkan", exact: true }).click();
    await expect(renter.page.getByText("Persentase refund sewa", { exact: true })).toBeVisible();
    await expect(renter.page.getByText("100%", { exact: true })).toBeVisible();
    await renter.page.keyboard.press("Escape").catch(() => {});

    // Delete the unreferenced tier, then the policy. "168 jam" tier text is not unique on a
    // shared page (other policies can carry the same boundary) — scope to this policy's own
    // `CardContent` (three levels above the name span: span -> name-div -> header-row-div ->
    // CardContent, the sibling of the header row that also holds this policy's own tiers).
    await admin.page.goto("/admin/cancellation-policies");
    const policyCard = policySpan(policyName).locator("../../..");
    await policyCard
      .getByText("≥ 168 jam sebelum mulai", { exact: true })
      .locator("..")
      .getByRole("button", { name: "Hapus", exact: true })
      .click();
    await expect(policyCard.getByText("≥ 168 jam sebelum mulai", { exact: true })).toHaveCount(0);

    await policyCard.getByRole("button", { name: "Hapus", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Kebijakan dihapus." })).toBeVisible();
    await expect(policySpan(policyName)).toHaveCount(0);
  });

  test("ADMIN-012 — filter admin orders by status/date/store and open read-only detail", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);
    const itemId = await e2e.fixtures.createItemInStore(store.storeId, { name: "Admin Orders Filter Camera", rentalPriceTier: TIER });
    const seeded = await e2e.fixtures.addCartLineForUser({ renterId: renter.userId, itemId, period: PERIOD });
    const checkout = await e2e.fixtures.checkoutCartForUser({ cartId: seeded.cartId, renterId: renter.userId });
    await e2e.fixtures.payOrderCheckout({ paymentIntentId: checkout.paymentIntentId });

    await admin.page.goto(`/admin/orders?storeId=${store.storeId}`);
    await expect(admin.page.getByRole("heading", { name: "Order", exact: true })).toBeVisible();
    await expect(admin.page.getByText("Admin Orders Filter Camera", { exact: true })).toBeVisible();

    await admin.page.goto(`/admin/orders?storeId=${store.storeId}&status=awaitingConfirmation`);
    await expect(admin.page.getByText("Admin Orders Filter Camera", { exact: true })).toBeVisible();

    await admin.page.goto(`/admin/orders?storeId=${store.storeId}&status=renting`);
    await expect(admin.page.getByText("Tidak ada order yang cocok", { exact: true })).toBeVisible();

    await admin.page.goto(`/admin/orders?storeId=${store.storeId}`);
    await admin.page.getByText("Admin Orders Filter Camera", { exact: true }).click();
    await expect(admin.page).toHaveURL(new RegExp(`/admin/orders/${checkout.orderId}$`));
    await expect(admin.page.getByRole("heading", { name: `Order ${checkout.orderId}` })).toBeVisible();
    await expect(admin.page.getByText(`Order line (1)`, { exact: true })).toBeVisible();
    // Read-only: no vendor/renter mutation controls on this page.
    await expect(admin.page.getByRole("button", { name: "Konfirmasi", exact: true })).toHaveCount(0);
    await expect(admin.page.getByRole("button", { name: "Batalkan", exact: true })).toHaveCount(0);

    // Unknown order ID.
    const notFound = await admin.page.goto("/admin/orders/00000000-0000-0000-0000-000000000000");
    expect(notFound?.status()).toBe(404);
  });

  test("ADMIN-013 — preview and resolve an open dispute with settlement acknowledgment", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Admin Dispute Resolve Camera",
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
      reason: "Barang rusak saat diterima, klaim ganti rugi",
      claimAmount: 50_000n,
    });

    await admin.page.goto("/admin/disputes?state=open");
    await expect(admin.page.getByRole("heading", { name: "Resolution Center", exact: true })).toBeVisible();
    await expect(admin.page.getByText("Admin Dispute Resolve Camera", { exact: true })).toBeVisible();
    await admin.page.getByText("Admin Dispute Resolve Camera", { exact: true }).click();
    await expect(admin.page).toHaveURL(new RegExp(`/admin/disputes/[a-zA-Z0-9-]+$`));

    const resolveButton = admin.page.getByRole("button", { name: "Selesaikan dispute", exact: true });
    await expect(resolveButton).toBeDisabled();

    // Award to vendor exceeds the held deposit (10,000) — a genuine shortfall.
    await admin.page.getByLabel("Ganti rugi ke vendor (dari deposit)").fill("50000");
    await admin.page.getByLabel("Catatan").fill("Deposit tidak cukup menutupi klaim vendor.");
    await admin.page.getByRole("button", { name: "Lihat perhitungan", exact: true }).click();
    await expect(admin.page.getByText("Sebagian keputusan tidak bisa didanai", { exact: true })).toBeVisible();
    await expect(resolveButton).toBeDisabled();

    // Editing an amount invalidates the stale preview.
    await admin.page.getByLabel("Ganti rugi ke vendor (dari deposit)").fill("40000");
    await expect(admin.page.getByText("Sebagian keputusan tidak bisa didanai", { exact: true })).toHaveCount(0);
    await expect(resolveButton).toBeDisabled();

    await admin.page.getByRole("button", { name: "Lihat perhitungan", exact: true }).click();
    await expect(admin.page.getByText("Sebagian keputusan tidak bisa didanai", { exact: true })).toBeVisible();
    await admin.page.getByLabel("Saya paham selisihnya tidak tertutupi").check();
    await expect(resolveButton).toBeEnabled();

    await resolveButton.click();
    await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Dispute diselesaikan." })).toBeVisible();
    await expect(admin.page).toHaveURL(/\/admin\/disputes$/);

    // Resolved dispute is read-only.
    await admin.page.goto(`/admin/disputes/${opened.disputeId}`);
    await expect(admin.page.getByText("Dispute ini sudah diselesaikan", { exact: false })).toBeVisible();
    await expect(admin.page.getByRole("button", { name: "Selesaikan dispute", exact: true })).toHaveCount(0);
  });

  test("ADMIN-014 — filter deposit settlements and follow their source order", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    const vendor = await e2e.persona("vendorOwner");
    const renter = await e2e.persona("renterReady");
    const store = await e2e.fixtures.getStoreRouteData(vendor.userId);

    const itemId = await e2e.fixtures.createItemInStore(store.storeId, {
      name: "Admin Deposit History Camera",
      deposit: 15_000n,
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
      reason: "Deposit history filter fixture dispute",
      claimAmount: 5_000n,
    });
    await e2e.fixtures.resolveDisputeAsAdmin({
      disputeId: opened.disputeId,
      adminId: admin.userId,
      awardToVendor: 3_000n,
      note: "Deposit history filter fixture note",
    });

    // Unfiltered — the settlement is present.
    await admin.page.goto("/admin/deposits");
    await expect(admin.page.getByRole("heading", { name: "Deposit History", exact: true })).toBeVisible();
    await expect(admin.page.getByText("Admin Deposit History Camera", { exact: true })).toBeVisible();
    await expect(admin.page.getByText("Deposit history filter fixture note", { exact: false })).toBeVisible();

    // Filtered by this order's id only.
    await admin.page.goto(`/admin/deposits?orderId=${checkout.orderId}`);
    await expect(admin.page.getByText("Admin Deposit History Camera", { exact: true })).toBeVisible();

    // Filtered by an unrelated order id — no match.
    await admin.page.goto("/admin/deposits?orderId=00000000-0000-0000-0000-000000000000");
    await expect(admin.page.getByText("Belum ada resolusi dispute yang tercatat", { exact: true })).toBeVisible();

    // Follow the order link back.
    await admin.page.goto(`/admin/deposits?orderId=${checkout.orderId}`);
    await admin.page.getByText("Admin Deposit History Camera", { exact: true }).click();
    await expect(admin.page).toHaveURL(new RegExp(`/admin/orders/${checkout.orderId}$`));
  });

  test("ADMIN-015 — mark withdrawals paid or failed with required confirmation/reason", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    // Two INDEPENDENT throwaway stores, not the shared `vendorOwner` persona: a store may
    // only have one in-flight withdrawal at a time (`withdrawal_one_in_flight`), and a second
    // request against the same scope while the first is still pending is correctly refused.
    const firstItemId = await e2e.fixtures.createItem({ name: "Admin Withdrawal Paid Item" });
    const firstStoreId = (await e2e.fixtures.getItemRouteData(firstItemId)).storeId;
    const firstOwnerId = await e2e.fixtures.getStoreOwnerId(firstStoreId);
    const secondItemId = await e2e.fixtures.createItem({ name: "Admin Withdrawal Fail Item" });
    const secondStoreId = (await e2e.fixtures.getItemRouteData(secondItemId)).storeId;
    const secondOwnerId = await e2e.fixtures.getStoreOwnerId(secondStoreId);

    const firstBankId = await e2e.fixtures.createBankInfo(firstOwnerId);
    const secondBankId = await e2e.fixtures.createBankInfo(secondOwnerId);
    await e2e.fixtures.creditVendorAvailable(firstStoreId, 50_000n);
    await e2e.fixtures.creditVendorAvailable(secondStoreId, 25_000n);
    await e2e.fixtures.requestVendorWithdrawalFor({
      storeId: firstStoreId,
      userId: firstOwnerId,
      amount: 50_000n,
      bankInfoId: firstBankId,
    });
    await e2e.fixtures.requestVendorWithdrawalFor({
      storeId: secondStoreId,
      userId: secondOwnerId,
      amount: 25_000n,
      bankInfoId: secondBankId,
    });

    await admin.page.goto("/admin/withdrawals?state=pending");
    await expect(admin.page.getByRole("heading", { name: "Penarikan Dana", exact: true })).toBeVisible();
    await expect(admin.page.getByText(/Rp\s?50\.000/)).toBeVisible();

    // `formatRupiah(amount)` sits 3 levels above its own text node before reaching `CardContent`
    // (the row that also holds `WithdrawalActions`' buttons as a later sibling).
    const paidCard = admin.page.getByText(/Rp\s?50\.000/).locator("../../..");
    admin.page.once("dialog", (dialog) => dialog.dismiss());
    await paidCard.getByRole("button", { name: "Tandai lunas", exact: true }).click();
    await expect(admin.page.locator("[data-sonner-toast]")).toHaveCount(0);

    admin.page.once("dialog", (dialog) => dialog.accept());
    await paidCard.getByRole("button", { name: "Tandai lunas", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Penarikan ditandai lunas." }),
    ).toBeVisible();

    await admin.page.goto("/admin/withdrawals?state=pending");
    const failCard = admin.page.getByText(/Rp\s?25\.000/).locator("../../..");
    await failCard.getByRole("button", { name: "Tandai gagal", exact: true }).click();
    await failCard.getByRole("button", { name: "Konfirmasi gagal", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Alasan wajib diisi" }),
    ).toBeVisible();

    await failCard.getByPlaceholder("Alasan gagal (dilihat pemilik dana)").fill("Rekening tujuan tidak valid");
    await failCard.getByRole("button", { name: "Konfirmasi gagal", exact: true }).click();
    await expect(
      admin.page.locator("[data-sonner-toast]").filter({ hasText: "Penarikan ditandai gagal — dana dikembalikan." }),
    ).toBeVisible();

    await admin.page.goto("/admin/withdrawals?state=paid");
    await expect(admin.page.getByText(/Rp\s?50\.000/)).toBeVisible();
    await expect(admin.page.getByRole("button", { name: "Tandai lunas", exact: true })).toHaveCount(0);

    await admin.page.goto("/admin/withdrawals?state=failed");
    await expect(admin.page.getByText("Rekening tujuan tidak valid", { exact: false })).toBeVisible();
  });

  test("ADMIN-016 — filter and inspect audit log entries", async ({ e2e }) => {
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/audit-log");
    await expect(admin.page.getByRole("heading", { name: "Audit Log", exact: true })).toBeVisible();

    // Entries left behind by earlier tests in this file (ADMIN-003's unpublish, ADMIN-006's
    // ban) are used directly — the audit log is a real accountability trail, not a fixture.
    await admin.page.goto("/admin/audit-log?action=item.unpublish");
    await expect(admin.page.getByText("item.unpublish", { exact: true }).first()).toBeVisible();

    await admin.page.goto("/admin/audit-log?action=user.ban");
    await expect(admin.page.getByText("user.ban", { exact: true }).first()).toBeVisible();
    await expect(admin.page.getByText(/target=user:/).first()).toBeVisible();

    await admin.page.goto(`/admin/audit-log?actorId=${admin.userId}`);
    await expect(admin.page.getByText("item.unpublish", { exact: true }).first()).toBeVisible();

    // No matches.
    await admin.page.goto("/admin/audit-log?action=no.such.action");
    await expect(admin.page.getByText("Tidak ada entri", { exact: true })).toBeVisible();
  });

  test("ADMIN-017 — unban a user restores the access a ban took away", async ({ e2e, browser, baseURL }, testInfo) => {
    testInfo.setTimeout(60_000);
    const admin = await e2e.persona("admin");
    await admin.page.goto("/admin/users");

    // Fresh signup with a live session, same technique as ADMIN-006 — a shared persona is
    // never banned since other spec files depend on it staying reachable.
    const targetEmail = `admin-unban-target-${Date.now()}@renthub-e2e.local`;
    const targetContext = await browser.newContext({ baseURL, locale: "id-ID", timezoneId: "Asia/Jakarta" });
    try {
      const signUpResponse = await targetContext.request.post("/api/auth/sign-up/email", {
        data: { name: "Unban Target E2E", email: targetEmail, password: E2E_PASSWORD },
        headers: { Origin: baseURL ?? "", "X-Forwarded-For": "127.0.0.51" },
      });
      expect(signUpResponse.ok()).toBe(true);
      await e2e.fixtures.findUserIdByEmail(targetEmail);

      const targetPage = await targetContext.newPage();
      await targetPage.goto("/account");
      await expect(targetPage.getByRole("heading", { name: "Akun Saya" })).toBeVisible();

      // Ban: the existing session is revoked outright (ADMIN-006's own assertion).
      await admin.page.locator("#email").fill(targetEmail);
      await admin.page.locator("#reason").fill("Pelanggaran kebijakan platform");
      await admin.page.getByRole("button", { name: "Ban pengguna", exact: true }).click();
      await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Pengguna diban." })).toBeVisible();

      await targetPage.reload();
      await expect(targetPage).toHaveURL(/\/sign-in$/);

      // Unban, through the new control mirroring the ban form's own conventions.
      await admin.page.locator("#unban-email").fill(targetEmail);
      await admin.page.getByRole("button", { name: "Cabut ban", exact: true }).click();
      const unbanDialog = admin.page.getByRole("dialog");
      await expect(unbanDialog.getByText(`Cabut ban untuk ${targetEmail}?`, { exact: true })).toBeVisible();
      await unbanDialog.getByRole("button", { name: "Ya, cabut ban", exact: true }).click();
      await expect(admin.page.locator("[data-sonner-toast]").filter({ hasText: "Ban pengguna dicabut." })).toBeVisible();

      await admin.page.goto("/admin/audit-log?action=user.unban");
      await expect(admin.page.getByText("user.unban", { exact: true }).first()).toBeVisible();

      // Regains access: the same credentials, redirected to sign-in a moment ago, now reach
      // the protected page — the block was live, not cached, so lifting it is immediately
      // effective on the very next request.
      await targetPage.getByLabel("Email").fill(targetEmail);
      await targetPage.getByLabel("Password").fill(E2E_PASSWORD);
      await targetPage.getByRole("button", { name: "Masuk", exact: true }).click();
      await expect(targetPage).toHaveURL(/^http:\/\/[^/]+\/$/, { timeout: 10_000 });
      await targetPage.goto("/account");
      await expect(targetPage.getByRole("heading", { name: "Akun Saya" })).toBeVisible();
    } finally {
      await targetContext.close();
    }
  });
});
