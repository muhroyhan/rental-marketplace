import type { Page } from "@playwright/test";

/**
 * Browser-facing fixed time. Server-side status fixtures should use explicit timestamps
 * derived from this instant instead of waiting for real payment, OTP, or lifecycle clocks.
 */
export const E2E_FIXED_NOW = new Date("2026-01-15T00:00:00.000Z");

export function e2eTime(hoursFromNow = 0): Date {
  return new Date(E2E_FIXED_NOW.getTime() + hoursFromNow * 60 * 60 * 1_000);
}

export async function installBrowserClock(page: Page, now = E2E_FIXED_NOW): Promise<void> {
  await page.clock.install({ time: now });
}
