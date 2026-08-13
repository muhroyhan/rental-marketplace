import { eq, sql } from "drizzle-orm";
import type { Database, Executor, Tx } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { store } from "@/db/schema/catalog";
import { review, reviewedUser } from "@/db/schema/dispute";
import { ConflictError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import { addDays } from "@/lib/time";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { assertRating, REVIEW_WINDOW_DAYS } from "./policy";

/**
 * Fase 10 — reviews (plan §4, §8 point 11).
 *
 * §8 point 11 settles what the manual left open: the renter rates the item and store after
 * the line is `completed`, one review per order line, within 30 days. Fase 10 adds the
 * mirror direction (`reviewed_user`) under the same three rules.
 *
 * "One per line" is a UNIQUE index, not an existence check (migration 0014). A check would
 * be a read-then-write across two statements, which two submits racing each other pass
 * simultaneously — the same anti-pattern review D1 (Fase 6) removed from status transitions.
 */

/**
 * The window opens at `settled_at`, not at `created_at` or `updated_at`.
 *
 * `settled_at` is stamped exactly once, by whichever path completed the line (the
 * settlement job or a dispute resolution), and never moves afterwards. `updated_at` moves
 * whenever any column is touched, so a line edited on day 40 would silently reopen its
 * review window.
 */
async function assertReviewable(
  tx: Tx,
  orderLineId: string,
  now: Date,
): Promise<{ line: typeof orderLine.$inferSelect; renterId: string; vendorUserId: string }> {
  const [line] = await tx.select().from(orderLine).where(eq(orderLine.id, orderLineId));
  if (!line) throw new NotFoundError("orderLine", orderLineId);

  if (line.status !== "completed") {
    throw new ConflictError(`Review hanya bisa ditulis setelah 'completed' (sekarang '${line.status}')`);
  }
  if (!line.settledAt) {
    // Unreachable while `completed` and `settled_at` are stamped together, but a review is
    // a permanent public record and this is cheaper than trusting that they always will be.
    throw new ConflictError("Order line belum punya waktu penyelesaian");
  }
  if (now > addDays(line.settledAt, REVIEW_WINDOW_DAYS)) {
    throw new ConflictError(`Jendela review ${REVIEW_WINDOW_DAYS} hari sudah lewat`);
  }

  const [orderRow] = await tx
    .select({ renterId: order.renterId })
    .from(order)
    .where(eq(order.id, line.orderId));
  if (!orderRow) throw new NotFoundError("order", line.orderId);

  const [storeRow] = await tx
    .select({ ownerId: store.ownerId })
    .from(store)
    .where(eq(store.id, line.storeId));
  if (!storeRow) throw new NotFoundError("store", line.storeId);

  return { line, renterId: orderRow.renterId, vendorUserId: storeRow.ownerId };
}

export type CreateReviewInput = {
  orderLineId: string;
  reviewerId: string;
  accuracy: number;
  function: number;
  communication: number;
  comment?: string;
  now?: Date;
};

/** Renter rates the item + store on §4's three axes. */
export async function createReview(db: Database, input: CreateReviewInput): Promise<string> {
  const now = input.now ?? new Date();

  assertRating("accuracy", input.accuracy);
  assertRating("function", input.function);
  assertRating("communication", input.communication);

  try {
    return await db.transaction(async (tx) => {
      const { line, renterId } = await assertReviewable(tx, input.orderLineId, now);
      if (renterId !== input.reviewerId) {
        throw new UnauthorizedError("Hanya renter order line ini yang bisa menilai item");
      }

      const [row] = await tx
        .insert(review)
        .values({
          orderLineId: line.id,
          orderId: line.orderId,
          reviewerId: input.reviewerId,
          storeId: line.storeId,
          itemId: line.itemId,
          accuracy: input.accuracy,
          function: input.function,
          communication: input.communication,
          comment: input.comment,
        })
        .returning({ id: review.id });
      return row.id;
    });
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Order line ini sudah pernah direview");
    }
    throw error;
  }
}

export type CreateUserReviewInput = {
  orderLineId: string;
  reviewerId: string;
  rating: number;
  comment?: string;
  now?: Date;
};

/** Vendor rates the renter — same three rules, opposite direction. */
export async function createUserReview(
  db: Database,
  input: CreateUserReviewInput,
): Promise<string> {
  const now = input.now ?? new Date();
  assertRating("rating", input.rating);

  try {
    return await db.transaction(async (tx) => {
      const { line, renterId, vendorUserId } = await assertReviewable(tx, input.orderLineId, now);
      if (vendorUserId !== input.reviewerId) {
        throw new UnauthorizedError("Hanya vendor order line ini yang bisa menilai renter");
      }

      const [row] = await tx
        .insert(reviewedUser)
        .values({
          orderLineId: line.id,
          reviewerId: input.reviewerId,
          revieweeId: renterId,
          rating: input.rating,
          comment: input.comment,
        })
        .returning({ id: reviewedUser.id });
      return row.id;
    });
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) {
      throw new ConflictError("Renter order line ini sudah pernah dinilai");
    }
    throw error;
  }
}

export type StoreRatingSummary = {
  count: number;
  accuracy: number | null;
  function: number | null;
  communication: number | null;
  overall: number | null;
};

/** Averages for a store profile. Null when there is nothing to average — never a fake 0. */
export async function getStoreRating(
  executor: Executor,
  storeId: string,
): Promise<StoreRatingSummary> {
  const [row] = await executor
    .select({
      count: sql<number>`count(*)::int`,
      accuracy: sql<string | null>`avg(${review.accuracy})`,
      function: sql<string | null>`avg(${review.function})`,
      communication: sql<string | null>`avg(${review.communication})`,
    })
    .from(review)
    .where(eq(review.storeId, storeId));

  const count = row?.count ?? 0;
  if (count === 0) {
    return { count: 0, accuracy: null, function: null, communication: null, overall: null };
  }

  const accuracy = Number(row.accuracy);
  const fn = Number(row.function);
  const communication = Number(row.communication);

  return {
    count,
    accuracy,
    function: fn,
    communication,
    overall: (accuracy + fn + communication) / 3,
  };
}

export async function listItemReviews(executor: Executor, itemId: string, limit = 20) {
  return executor
    .select()
    .from(review)
    .where(eq(review.itemId, itemId))
    .orderBy(sql`${review.createdAt} DESC`)
    .limit(limit);
}

export async function getReviewForLine(executor: Executor, orderLineId: string) {
  const [row] = await executor.select().from(review).where(eq(review.orderLineId, orderLineId));
  return row ?? null;
}

/** The vendor's rating of the renter for this line — the mirror `createUserReview` writes (audit U1.5). */
export async function getUserReviewForLine(executor: Executor, orderLineId: string) {
  const [row] = await executor
    .select()
    .from(reviewedUser)
    .where(eq(reviewedUser.orderLineId, orderLineId));
  return row ?? null;
}


