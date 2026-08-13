import { db } from "@/db/client";
import { addDisputeMessage } from "@/modules/dispute/service";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseBody, parseParams } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { disputeIdParam, disputeMessageBody } from "@/lib/api/v1-schemas";

/**
 * Post to a dispute thread.
 *
 * `addDisputeMessage` applies the same participation test as opening — `loadLineForParty` on
 * the dispute's own order line — and refuses a closed dispute. Both checks live in the
 * service, so this route only resolves the actor, spends its rate-limit budget, and validates
 * shape.
 *
 * Shares the `disputeWrite` bucket with opening a dispute on purpose: the abuse worth limiting
 * is a flood of thread activity, and splitting the budget would let a spammer alternate
 * between the two to get twice the allowance.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ disputeId: string }> },
): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("disputeWrite", req, actor);

    const { disputeId } = parseParams(await params, disputeIdParam);
    const { value } = await parseBody(req, disputeMessageBody);

    const messageId = await addDisputeMessage(db, {
      disputeId,
      senderUserId: actor.userId,
      body: value.body,
    });

    return apiOk({ messageId }, { status: 201 });
  });
}
