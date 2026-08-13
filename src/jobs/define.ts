import { inngest } from "./client";
import { recordCron } from "./schedule";

type CronHandler = Parameters<typeof inngest.createFunction>[1];

/**
 * Define a scheduled job.
 *
 * One entry point for every cron in the project, for two reasons. It normalises the
 * Inngest v4 shape (triggers live inside the options object), and — more importantly — it
 * records the schedule in `REGISTERED_CRONS` so `jobs.test.ts` can assert that no job ever
 * shipped with a bare, UTC-evaluated cron expression (review G1). A missing timezone
 * produces no error at runtime, just a job silently running seven hours off, so the only
 * defence is a test that can see every schedule at once.
 */
export function defineCronJob(spec: { id: string; cron: string }, handler: CronHandler) {
  recordCron(spec);
  return inngest.createFunction({ id: spec.id, triggers: [{ cron: spec.cron }] }, handler);
}
