import { db } from "@/db/client";
import { listItems } from "@/modules/catalog/queries";
import { resolveOptionalApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseQuery } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { listItemsQuery } from "@/lib/api/v1-schemas";

/**
 * The catalogue is public, so the actor is OPTIONAL — a signed-out client gets the same
 * listing the website shows. Resolving it anyway means an authenticated caller is rate limited
 * per session instead of sharing an IP bucket with everyone behind the same NAT.
 *
 * No authorization logic lives here. `listItems` applies `publishedItemFilter()` itself, which
 * is the same rule the web pages get; re-deriving visibility at the route would be a second
 * copy to keep in agreement.
 */
export async function GET(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveOptionalApiActor(req);
    await enforceRateLimit("read", req, actor);

    const query = parseQuery(req, listItemsQuery);
    const result = await listItems(db, {
      categorySlug: query.categorySlug,
      city: query.city,
      storeId: query.storeId,
      minPrice: query.minPrice === undefined ? undefined : BigInt(query.minPrice),
      maxPrice: query.maxPrice === undefined ? undefined : BigInt(query.maxPrice),
      cursor: query.cursor,
      limit: query.limit,
    });

    return apiOk(result);
  });
}
