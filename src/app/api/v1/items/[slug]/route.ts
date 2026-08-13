import { db } from "@/db/client";
import { getItemBySlug } from "@/modules/catalog/queries";
import { resolveOptionalApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseParams } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { itemSlugParam } from "@/lib/api/v1-schemas";
import { NotFoundError } from "@/lib/errors";

/**
 * `getItemBySlug` returns `null` for an unpublished item rather than the row — the visibility
 * rule is the query's, not this route's. Turning that into a 404 (not a 403) is deliberate:
 * distinguishing "draft" from "does not exist" would let anyone enumerate vendors' unpublished
 * catalogue by slug.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string }> },
): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveOptionalApiActor(req);
    await enforceRateLimit("read", req, actor);

    const { slug } = parseParams(await params, itemSlugParam);
    const item = await getItemBySlug(db, slug);
    if (!item) throw new NotFoundError("item", slug);

    return apiOk(item);
  });
}
