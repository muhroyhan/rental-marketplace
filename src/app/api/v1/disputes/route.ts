import { db } from "@/db/client";
import { openDispute } from "@/modules/dispute/service";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseBody } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { disputeOpenBody } from "@/lib/api/v1-schemas";

/**
 * Raise a claim on a returned order line. Either side may — the vendor's damage claim is the
 * main driver (§7.2), the renter's is the counterpart.
 *
 * `openDispute` is the wrapper: it runs `withSerializableRetry` and maps the partial unique
 * index `dispute_one_open_per_line` onto a `ConflictError`, so "one live dispute per line"
 * stays a database guarantee rather than a hope. Its `loadLineForParty` decides who is allowed
 * to open one, which is why this route contains no authorization of its own.
 *
 * A caller who is neither renter nor vendor of the line gets `UnauthorizedError` from the
 * service. That is deliberately NOT softened to 404 here: unlike an order id, an `orderLineId`
 * is only obtainable from an order the caller can already see, so there is nothing to
 * enumerate — and a 401 tells an honest client something actionable.
 */
export async function POST(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("disputeWrite", req, actor);

    const { value } = await parseBody(req, disputeOpenBody);

    const result = await openDispute(db, {
      orderLineId: value.orderLineId,
      openedByUserId: actor.userId,
      reason: value.reason,
      claimAmount: value.claimAmount === undefined ? undefined : BigInt(value.claimAmount),
    });

    return apiOk({ disputeId: result.disputeId, role: result.role }, { status: 201 });
  });
}
