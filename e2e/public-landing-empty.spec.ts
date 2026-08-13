import { test, expect } from "./fixtures";

/**
 * PUBLIC-001's empty-state half: "Belum ada kategori" / "Belum ada item yang dipublikasikan"
 * are rendered from an UNSCOPED, site-wide `listCategories`/`listItems` query (see
 * `src/app/(public)/page.tsx`) — there is no per-test scoping possible. Under
 * `fullyParallel: true`, any other spec file's in-flight fixture (created, not yet cleaned
 * up in its own test's `finally`) makes a literal zero-rows assertion inherently racy — this
 * was the root cause of the "PUBLIC-001 flake under parallel load".
 *
 * Root-cause fix: this file runs in the dedicated `chromium-isolated` Playwright project
 * (see playwright.config.ts), which `dependencies` on the main `chromium` project — Playwright
 * guarantees the main project's tests have ALL fully finished (and their fixtures cleaned up)
 * before this file's tests start, and nothing else runs concurrently with it. That gives the
 * only true guarantee a literal "zero categories/items" assertion can rely on, without
 * weakening the assertion itself or forcing the whole suite to run single-worker.
 */
test.describe("Task 2 — Public + Catalog (isolated)", () => {
  test("PUBLIC-001 — render empty marketplace landing state", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByText("Belum ada kategori", { exact: true })).toBeVisible();
    await expect(page.getByText("Belum ada item yang dipublikasikan", { exact: true })).toBeVisible();
  });
});
