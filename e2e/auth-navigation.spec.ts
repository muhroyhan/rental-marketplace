import { test, expect } from "./fixtures";
import { E2E_PASSWORD } from "./support/personas";

test.describe("Task 1 — Auth + Navigation", () => {
  test("AUTH-001 — sign in successfully and reach the marketplace", async ({ page, e2e }) => {
    const renter = await e2e.persona("renterReady");

    await page.goto("/sign-in");
    await expect(page.getByRole("heading", { name: "Masuk ke RentHub" })).toBeVisible();

    await page.getByLabel("Email").fill(renter.email);
    await page.getByLabel("Password").fill(E2E_PASSWORD);
    await page.getByRole("button", { name: "Masuk", exact: true }).click();

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Sewa barang apa saja, kapan saja" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Keranjang", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Pesanan", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Akun", exact: true })).toBeVisible();
  });

  test("AUTH-002 — reject missing and malformed sign-in input inline", async ({ page }) => {
    await page.goto("/sign-in");

    await page.getByRole("button", { name: "Masuk", exact: true }).click();
    const validationAlerts = page.getByRole("alert").filter({
      hasText: /Email tidak valid|Password wajib diisi/,
    });
    await expect(validationAlerts).toHaveCount(2);
    await expect(page.getByRole("alert").filter({ hasText: "Email tidak valid" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Password wajib diisi" })).toBeVisible();

    await page.reload();
    await page.getByLabel("Email").fill("bukan-email");
    await page.getByRole("button", { name: "Masuk", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Email tidak valid" })).toBeVisible();
    await expect(page).toHaveURL(/\/sign-in$/);

    await page.reload();
    await page.getByLabel("Email").fill("valid@example.com");
    await page.getByRole("button", { name: "Masuk", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Password wajib diisi" })).toBeVisible();
    await expect(page.getByLabel("Email")).toHaveValue("valid@example.com");
    await expect(page).toHaveURL(/\/sign-in$/);
  });

  test("AUTH-003 — show a recoverable error for invalid credentials", async ({ page, e2e }) => {
    const renter = await e2e.persona("renterReady");
    const invalidPassword = `${E2E_PASSWORD}-wrong`;

    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(renter.email);
    await page.getByLabel("Password").fill(invalidPassword);
    await page.getByRole("button", { name: "Masuk", exact: true }).click();

    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.locator("[data-sonner-toast]")).toBeVisible();
    await expect(page.getByLabel("Email")).toHaveValue(renter.email);
    await expect(page.getByLabel("Password")).toHaveValue(invalidPassword);
    await expect(page.getByRole("button", { name: "Masuk", exact: true })).toBeEnabled();
  });

  test("AUTH-006 — preserve session and redirect authenticated users away from auth pages", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    await renter.page.goto("/account");
    await expect(renter.page).toHaveURL(/\/account$/);
    await expect(renter.page.getByRole("heading", { name: "Akun Saya" })).toBeVisible();

    await renter.page.reload();
    await expect(renter.page.getByRole("heading", { name: "Akun Saya" })).toBeVisible();

    await renter.page.goto("/sign-in");
    await expect(renter.page).toHaveURL(/\/$/);
    await expect(renter.page.getByRole("heading", { name: "Sewa barang apa saja, kapan saja" })).toBeVisible();

    await renter.page.goto("/sign-up");
    await expect(renter.page).toHaveURL(/\/$/);
  });

  test("NAV-003 — redirect unauthenticated deep links to sign-in", async ({ page }) => {
    for (const route of ["/cart", "/checkout", "/orders", "/account/addresses", "/vendor/dashboard", "/admin/dashboard"]) {
      await page.goto(route);
      await expect(page).toHaveURL(/\/sign-in$/);
      await expect(page.getByRole("heading", { name: "Masuk ke RentHub" })).toBeVisible();
    }
  });

  test("NAV-004 — prevent a normal renter from entering admin routes", async ({ e2e }) => {
    const renter = await e2e.persona("renterReady");

    for (const route of ["/admin/dashboard", "/admin/items"]) {
      await renter.page.goto(route);
      await expect(renter.page).toHaveURL(/\/$/);
      await expect(renter.page.getByRole("heading", { name: "Sewa barang apa saja, kapan saja" })).toBeVisible();
      await expect(renter.page.getByRole("link", { name: "Verifikasi KYC", exact: true })).toHaveCount(0);
    }
  });
});
