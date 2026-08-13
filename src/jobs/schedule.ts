import { CRON_TZ } from "@/lib/time";

/**
 * Every cron expression in this project goes through here.
 *
 * Plan §10 says all jobs are scheduled in Asia/Jakarta, but a bare `0 9 * * *` is
 * evaluated in UTC — the job would run at 16:00 WIB and nothing would error, log, or
 * otherwise hint that it is seven hours off (review G1). Funnelling every schedule
 * through one helper makes the timezone impossible to forget, and `jobs.test.ts` asserts
 * that no registered job carries a raw expression.
 */
export function jakartaCron(expression: string): string {
  return `TZ=${CRON_TZ} ${expression}`;
}

export const CRON_TZ_PREFIX = `TZ=${CRON_TZ} `;

/**
 * The cron of every job defined via `defineCronJob`, recorded as it is created.
 *
 * Inngest keeps a function's trigger config in internals that are awkward to assert
 * against, so registration writes here too. `jobs.test.ts` reads this to prove no job
 * shipped with a bare, UTC-evaluated cron expression (review G1).
 */
export const REGISTERED_CRONS: { id: string; cron: string }[] = [];

export function recordCron(spec: { id: string; cron: string }): { id: string; cron: string } {
  REGISTERED_CRONS.push(spec);
  return spec;
}

/** Schedules from plan §10, with the fast/slow split from review B1 applied to BOTH sweeps. */
export const SCHEDULES = {
  /** Short-window work: instant bookings and rentals under 6 hours (review B1). */
  fastSweep: jakartaCron("*/10 * * * *"),
  /** Everything else. */
  hourly: jakartaCron("0 * * * *"),
  expireHolds: jakartaCron("*/10 * * * *"),
  at00: jakartaCron("0 0 * * *"),
  at01: jakartaCron("0 1 * * *"),
  at06: jakartaCron("0 6 * * *"),
  at08: jakartaCron("0 8 * * *"),
  at09: jakartaCron("0 9 * * *"),
  at15: jakartaCron("0 15 * * *"),
  at19: jakartaCron("0 19 * * *"),
  /** Sunday 20:00. */
  weeklySunday20: jakartaCron("0 20 * * 0"),
  /** 1 January 00:00. */
  yearly: jakartaCron("0 0 1 1 *"),
} as const;
