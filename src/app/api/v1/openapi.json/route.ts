import { buildOpenApiDocument } from "@/lib/api/openapi";

/**
 * Served, not committed as a file, so it cannot go stale: it is regenerated from the live Zod
 * schemas on every request. There is no build step to forget to run.
 *
 * Public — an API description is not a secret, and requiring a token to read the document a
 * client needs in order to obtain a token is a loop.
 */
export async function GET(): Promise<Response> {
  return Response.json(buildOpenApiDocument());
}
