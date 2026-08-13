import { defineConfig, devices } from "@playwright/test";
import { configureE2EEnvironment } from "./e2e/support/environment";

const e2e = configureE2EEnvironment();

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 30_000,
  expect: { timeout: 7_500 },
  reporter: [["list"], ["html", { open: "never" }]],
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  use: {
    baseURL: e2e.baseURL,
    locale: "id-ID",
    timezoneId: "Asia/Jakarta",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  webServer: {
    command: "pnpm e2e:db:reset && pnpm exec next dev --port 3100",
    url: e2e.baseURL,
    reuseExistingServer: process.env.E2E_REUSE_SERVER === "1",
    timeout: 120_000,
    env: {
      ...process.env,
      DATABASE_URL: e2e.databaseURL,
      BETTER_AUTH_URL: e2e.baseURL,
      APP_URL: e2e.baseURL,
      BETTER_AUTH_SECRET: e2e.authSecret,
      NODE_ENV: "development",
      E2E_NEXT_DIST_DIR: ".next/e2e",
      TZ: "Asia/Jakarta",
      BITESHIP_API_KEY: "",
      BITESHIP_WEBHOOK_TOKEN: "",
      WHATSAPP_ACCESS_TOKEN: "",
      WHATSAPP_PHONE_NUMBER_ID: "",
      RESEND_API_KEY: "",
    },
  },
  projects: [
    {
      name: "chromium",
      testIgnore: "**/public-landing-empty.spec.ts",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // Isolated from every other spec: `dependencies` makes Playwright wait for the
      // `chromium` project to fully finish (including each test's own fixture cleanup)
      // before this project's tests start, and nothing else runs concurrently with it. Only
      // `public-landing-empty.spec.ts` needs this — see that file for why.
      name: "chromium-isolated",
      testMatch: "**/public-landing-empty.spec.ts",
      fullyParallel: false,
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
