import { db } from "@/db/client";
import { listOrdersForRenter } from "@/modules/order/queries";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseQuery } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { listOrdersQuery } from "@/lib/api/v1-schemas";

/**
 * Scoped by construction: `renterId` comes from the resolved actor, never from the query
 * string, so there is no id for a caller to swap. That is why this route contains no
 * authorization check of its own — the scoping IS the check, and `listOrdersForRenter` filters
 * on it in SQL.
 */
export async function GET(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("read", req, actor);

    const query = parseQuery(req, listOrdersQuery);
    const result = await listOrdersForRenter(db, {
      renterId: actor.userId,
      cursor: query.cursor,
      limit: query.limit,
    });

    return apiOk(result);
  });
}
