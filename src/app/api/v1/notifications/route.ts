import { db } from "@/db/client";
import {
  countUnreadNotifications,
  listNotificationsForRecipients,
} from "@/modules/notification/queries";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseQuery } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { listNotificationsQuery } from "@/lib/api/v1-schemas";

/**
 * One inbox covering both hats the caller may wear.
 *
 * A vendor-facing notification's `recipientId` is a STORE id, not a user id (the Fase 8 shape
 * the web inbox also has to deal with), so the recipient set is the user plus every store they
 * own. Mirrors what `/account/notifications` and `/vendor/notifications` do between them,
 * rather than making a mobile client call two endpoints and merge.
 */
export async function GET(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("read", req, actor);

    const query = parseQuery(req, listNotificationsQuery);
    const stores = await listStoresForOwner(db, actor.userId);
    const recipientIds = [actor.userId, ...stores.map((store) => store.id)];

    const [result, unread] = await Promise.all([
      listNotificationsForRecipients(db, recipientIds, {
        cursor: query.cursor,
        limit: query.limit,
      }),
      countUnreadNotifications(db, recipientIds),
    ]);

    return apiOk({ ...result, unreadCount: unread });
  });
}
