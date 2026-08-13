import { db } from "@/db/client";
import { getDefaultSearchProvider } from "@/integrations/search";
import { resolveOptionalApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseQuery } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { searchQuery } from "@/lib/api/v1-schemas";

/**
 * Its own route, and its own rate-limit bucket, because it is the expensive one: full-text
 * ranking plus a trigram similarity pass plus a correlated popularity subquery, and with
 * `near` a PostGIS distance computation on top (review R3). Folding it into `/items` as a
 * query flag would have given the cheapest and the most expensive request the same budget.
 */
export async function GET(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveOptionalApiActor(req);
    await enforceRateLimit("search", req, actor);

    const query = parseQuery(req, searchQuery);
    const near =
      query.lat !== undefined && query.lng !== undefined
        ? { lat: query.lat, lng: query.lng, radiusKm: query.radiusKm ?? 25 }
        : undefined;

    const result = await getDefaultSearchProvider().search(db, {
      q: query.q,
      categorySlug: query.categorySlug,
      city: query.city,
      near,
      sort: query.sort,
      cursor: query.cursor,
      limit: query.limit,
    });

    return apiOk(result);
  });
}
