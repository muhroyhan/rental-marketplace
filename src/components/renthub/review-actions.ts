"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { toActionResult, type ActionResult } from "@/lib/action-result";
import { ValidationError } from "@/lib/errors";
import { createReview, createUserReview } from "@/modules/dispute/review";
import { RATING_MAX, RATING_MIN } from "@/modules/dispute/policy";

/**
 * Review submission, both directions (audit U1.5). `createReview` (renter rates item+store)
 * and `createUserReview` (vendor rates renter) had zero production callers — Fase 10 built
 * both under identical rules ("one per line", 30-day window from `settled_at`) and neither
 * was ever reachable outside a test.
 *
 * Both call the SERVICE function directly rather than a `do*` half — unlike checkout/
 * withdrawal/reschedule, review has no `withSerializableRetry` wrapper of its own:
 * `createReview`/`createUserReview` already open their own transaction and the "one per
 * line" double-submit guard is `review`/`reviewed_user`'s own UNIQUE index on
 * `order_line_id`, mapped to `ConflictError` right there in the service (migration 0014).
 * There is no `do*` half here to accidentally bypass.
 *
 * Actor from the session always. `createReview`/`createUserReview` re-check that the actor
 * is actually the renter/vendor of the line (`assertReviewable` + the role comparison), so a
 * forged `reviewerId` would be refused even if this schema had a field for one — it does not.
 */

const ratingSchema = z.number().int().min(RATING_MIN).max(RATING_MAX);

const itemReviewSchema = z.object({
  orderLineId: z.string().min(1),
  accuracy: ratingSchema,
  function: ratingSchema,
  communication: ratingSchema,
  comment: z.string().trim().max(2000).optional(),
});
export type CreateReviewActionInput = z.input<typeof itemReviewSchema>;

export async function createReviewAction(
  input: CreateReviewActionInput & { orderId?: string },
): Promise<ActionResult<{ reviewId: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = itemReviewSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const reviewId = await createReview(db, {
      orderLineId: parsed.data.orderLineId,
      reviewerId: session.user.id,
      accuracy: parsed.data.accuracy,
      function: parsed.data.function,
      communication: parsed.data.communication,
      comment: parsed.data.comment,
    });

    if (input.orderId) revalidatePath(`/orders/${input.orderId}`);
    revalidatePath("/orders");
    return { reviewId };
  });
}

const userReviewSchema = z.object({
  orderLineId: z.string().min(1),
  rating: ratingSchema,
  comment: z.string().trim().max(2000).optional(),
});
export type CreateUserReviewActionInput = z.input<typeof userReviewSchema>;

export async function createUserReviewAction(
  input: CreateUserReviewActionInput,
): Promise<ActionResult<{ reviewId: string }>> {
  return toActionResult(async () => {
    const session = await requireSession();
    const parsed = userReviewSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Input tidak valid");

    const reviewId = await createUserReview(db, {
      orderLineId: parsed.data.orderLineId,
      reviewerId: session.user.id,
      rating: parsed.data.rating,
      comment: parsed.data.comment,
    });

    revalidatePath(`/vendor/orders/${parsed.data.orderLineId}`);
    revalidatePath("/vendor/orders");
    return { reviewId };
  });
}
