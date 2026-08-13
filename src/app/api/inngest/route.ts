import { serve } from "inngest/next";
import { inngest } from "@/jobs/client";
import { JOB_REGISTRY } from "@/jobs/registry";

/** Plan §3: `api/inngest/route.ts`. Serving only — every job body lives in `src/jobs`. */
export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [...JOB_REGISTRY],
});
