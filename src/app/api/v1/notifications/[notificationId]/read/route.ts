import { db } from "@/db/client";
import { markNotificationRead } from "@/modules/notification/service";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseParams } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { notificationIdParam } from "@/lib/api/v1-schemas";

/**
 * The one state change in v1, and it moves no money — the mutations that do (checkout,
 * withdrawal, dispute) are deliberately absent until the read surface has settled.
 *
 * `markNotificationRead` is a guarded UPDATE keyed on the recipient set, so marking someone
 * else's notification read matches zero rows and returns `false`. The route reports that as
 * `{ marked: false }` rather than inventing a 403: the caller genuinely cannot tell whether
 * the id was theirs and already read, or never theirs at all, and neither can they learn it
 * from the response — which is the property worth keeping.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ notificationId: string }> },
): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("read", req, actor);

    const { notificationId } = parseParams(await params, notificationIdParam);
    const stores = await listStoresForOwner(db, actor.userId);
    const recipientIds = [actor.userId, ...stores.map((store) => store.id)];

    const marked = await markNotificationRead(db, { notificationId, recipientIds });
    return apiOk({ marked });
  });
}
