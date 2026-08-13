import { describe, it, expect } from "vitest";
import { JOB_REGISTRY } from "./registry";
import { CRON_TZ_PREFIX, REGISTERED_CRONS, SCHEDULES } from "./schedule";

/**
 * Static assertions over the job registry. Importing the registry is what registers every
 * cron, so these run without a database or an Inngest runtime.
 */
describe("job registry", () => {
  it("registers every job exactly once, with no duplicate ids", () => {
    const ids = REGISTERED_CRONS.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(JOB_REGISTRY.length).toBe(REGISTERED_CRONS.length);
  });

  it("covers plan §10's full job list", () => {
    const ids = new Set(REGISTERED_CRONS.map((spec) => spec.id));
    for (const expected of [
      "expire-availability-holds",
      "expire-payment-intents",
      "auto-cancel-orders",
      "auto-cancel-orders-fast",
      "auto-update-order-status",
      "auto-update-order-status-instant",
      "settle-completed-orders",
      "overdue-handler",
      "auto-cancel-pending-verification",
      "auto-remind-pending-verification",
      "due-date-reminder",
      "waiting-for-delivery-notification",
      "reminder-send-product",
      "cart-reminder",
      "auto-update-promo-status",
      "reset-cancel-counter",
    ]) {
      expect(ids).toContain(expected);
    }
  });

  /**
   * Review G1. A bare `0 9 * * *` runs at 09:00 UTC — 16:00 WIB — and nothing at runtime
   * complains. This is the only place that mistake can be caught.
   */
  it("EVERY cron carries the Asia/Jakarta prefix", () => {
    for (const spec of REGISTERED_CRONS) {
      expect(spec.cron.startsWith(CRON_TZ_PREFIX), `${spec.id} -> "${spec.cron}"`).toBe(true);
    }
  });

  it("every SCHEDULES entry is timezone-pinned too, including ones not yet used", () => {
    for (const [name, cron] of Object.entries(SCHEDULES)) {
      expect(cron.startsWith(CRON_TZ_PREFIX), `${name} -> "${cron}"`).toBe(true);
    }
  });

  it("the short-window sweeps really do run more often than hourly (review B1)", () => {
    // Auto-cancel's fast lane exists because instant bookings have a 1-hour window; an
    // hourly sweep could overshoot it by nearly 2x.
    expect(SCHEDULES.fastSweep).toContain("*/10");
    expect(SCHEDULES.hourly).toContain("0 * * * *");

    const fastLaneJobs = REGISTERED_CRONS.filter((spec) => spec.cron === SCHEDULES.fastSweep).map(
      (spec) => spec.id,
    );
    expect(fastLaneJobs).toContain("auto-cancel-orders-fast");
    expect(fastLaneJobs).toContain("auto-update-order-status-instant");
    expect(fastLaneJobs).toContain("expire-payment-intents");
  });
});
