import { db } from "@/db/client";
import { checkout } from "@/modules/order/service";
import { resolveApiActor } from "@/lib/api/actor";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { parseBody } from "@/lib/api/parse";
import { requireIdempotencyKey, withIdempotency } from "@/lib/api/idempotency";
import { apiOk, withApiErrorHandling } from "@/lib/api/respond";
import { checkoutBody } from "@/lib/api/v1-schemas";

/**
 * Turn the caller's cart into an order.
 *
 * Calls the `checkout` WRAPPER, never `doHoldSlots`/`doReservePromoUsage` underneath it. Only
 * the wrapper opens the outermost SERIALIZABLE transaction and retries on `40001`, and that
 * retry is the whole mechanism by which two renters racing for the last slot resolve into one
 * winner instead of an overbooking. Reaching past it would silently drop the isolation level
 * the correctness argument depends on.
 *
 * ## Why `Idempotency-Key` is mandatory here and nowhere else
 *
 * Duplicate orders were already impossible before this endpoint existed: `checkout`'s cart
 * guard flips the cart to `converted` in the same transaction, so a second attempt raises
 * `ConflictError` — verified by probe, sequentially and concurrently, one order both times.
 *
 * The gap this closes is the timed-out retry. The first request succeeded, its response was
 * lost in transit, and the client re-sends: without a key it gets a bare 409 and has no way to
 * learn the `orderId` and `paymentIntentId` its own successful call produced. The order exists
 * and is unreachable — the client can neither pay for it nor tell "I already did this" from
 * "someone else converted my cart". With the key, the retry receives the original response.
 *
 * `cartId` still comes from the body rather than being derived from the session: a renter may
 * hold several carts, and `checkout` verifies ownership itself.
 */
export async function POST(req: Request): Promise<Response> {
  return withApiErrorHandling(async () => {
    const actor = await resolveApiActor(req);
    await enforceRateLimit("checkout", req, actor);

    const key = requireIdempotencyKey(req);
    const { value, raw } = await parseBody(req, checkoutBody);

    const outcome = await withIdempotency(
      { actor, key, endpoint: "POST /checkout", body: raw },
      async () => {
        const result = await checkout(db, { cartId: value.cartId, renterId: actor.userId });
        /**
         * Serialised here rather than by `apiOk`, because this object is also what gets
         * STORED for replay — a `bigint` would throw on the way into `jsonb`, and a replayed
         * response has to be byte-identical to the original.
         */
        return {
          status: 201,
          body: {
            orderId: result.orderId,
            paymentIntentId: result.paymentIntentId,
            capturedTotal: String(result.capturedTotal),
            amountDue: String(result.amountDue),
            balancePortion: String(result.balancePortion),
            gatewayPortion: String(result.gatewayPortion),
            expiresAt: result.expiresAt.toISOString(),
          },
        };
      },
    );

    return apiOk(outcome.body, { status: outcome.status });
  });
}
