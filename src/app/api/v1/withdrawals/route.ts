import { db } from "@/db/client";
import { requestWithdrawal } from "@/modules/withdrawal/service";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseBody } from "@/lib/api/parse";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { withdrawalBody } from "@/lib/api/v1-schemas";

/**
 * Ask for money to leave the platform.
 *
 * Calls `requestWithdrawal`, the wrapper — the same reasoning as checkout. Its serializable
 * transaction is what makes the balance check mean anything: the check and the debit share one
 * transaction so SSI aborts the loser of two concurrent requests, and a `40001` retry re-reads
 * a balance that has already shrunk.
 *
 * No ownership check here. `assertMayWithdraw` inside the service verifies that a `vendor`
 * scope names a store the caller owns and that a `renter` scope names the caller themselves,
 * and additionally applies the outstanding-debt gate. The review confirmed that path already
 * safe, so re-deriving it at the route would be a second copy to keep in agreement.
 *
 * No `Idempotency-Key`: a duplicate request cannot double-pay, because
 * `withdrawal_one_in_flight` is a partial UNIQUE index — a second in-flight withdrawal for the
 * same scope is refused by the database. The client's retry gets a clear conflict rather than
 * a second payout.
 */
export async function POST(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("withdrawalRequest", req, actor);

    const { value } = await parseBody(req, withdrawalBody);

    const result = await requestWithdrawal(db, {
      scope: value.scope,
      scopeId: value.scopeId,
      userId: actor.userId,
      amount: BigInt(value.amount),
      bankInfoId: value.bankInfoId,
    });

    return apiOk(
      { withdrawalRequestId: result.withdrawalRequestId, amount: String(result.amount) },
      { status: 201 },
    );
  });
}
