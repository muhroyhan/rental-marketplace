import { db } from "@/db/client";
import { getOrderForRenter } from "@/modules/order/queries";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseParams } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { orderIdParam } from "@/lib/api/v1-schemas";
import { NotFoundError } from "@/lib/errors";

/**
 * `getOrderForRenter` takes both ids and filters on them together, so another renter's order
 * comes back `null` — indistinguishable from one that does not exist. Answering 404 rather
 * than 403 keeps it that way; a 403 would confirm the id is real and let someone enumerate
 * orders.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("read", req, actor);

    const { orderId } = parseParams(await params, orderIdParam);
    const order = await getOrderForRenter(db, { orderId, renterId: actor.userId });
    if (!order) throw new NotFoundError("order", orderId);

    return apiOk(order);
  });
}
