import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import { order, orderLine } from "@/db/schema/order";
import { cart, cartLine } from "@/db/schema/cart";
import { user } from "@/db/schema/identity";
import { notification } from "@/db/schema/notification";
import { addHours } from "@/lib/time";

/**
 * Read-only queries feeding Fase 8's notification jobs. Kept apart from
 * `notification/service.ts` so the dedupe mechanism stays independent of what any one job
 * happens to look for.
 */

export type NotifiableLine = { orderLineId: string; renterId: string };

/**
 * `due-date-reminder` (08:00 WIB): rentals ending within the next 24 hours.
 *
 * The window is bounded on BOTH sides. An open-ended "ends before tomorrow" would re-select
 * every already-overdue rental every morning; those belong to `overdue-handler`, not here.
 */
export async function findRentalsDueSoon(
  executor: Executor,
  input: { now: Date; withinHours?: number; limit?: number },
): Promise<NotifiableLine[]> {
  const until = addHours(input.now, input.withinHours ?? 24);

  const rows = await executor
    .select({ orderLineId: orderLine.id, renterId: order.renterId })
    .from(orderLine)
    .innerJoin(order, eq(orderLine.orderId, order.id))
    .where(
      and(
        eq(orderLine.status, "renting"),
        sql`upper(${orderLine.period}) > ${input.now.toISOString()}`,
        sql`upper(${orderLine.period}) <= ${until.toISOString()}`,
      ),
    )
    .limit(input.limit ?? 500);

  return rows;
}

/**
 * `waiting-for-delivery-notification` (06:00 WIB): vendors who still have not dispatched.
 */
export async function findLinesAwaitingDispatch(
  executor: Executor,
  input: { limit?: number } = {},
): Promise<{ orderLineId: string; storeId: string }[]> {
  return executor
    .select({ orderLineId: orderLine.id, storeId: orderLine.storeId })
    .from(orderLine)
    .where(eq(orderLine.status, "waitingForDelivery"))
    .limit(input.limit ?? 500);
}

/**
 * `reminder-send-product` (00:00 WIB): rentals starting today that have not gone out yet.
 */
export async function findLinesStartingSoon(
  executor: Executor,
  input: { now: Date; withinHours?: number; limit?: number },
): Promise<{ orderLineId: string; storeId: string }[]> {
  const until = addHours(input.now, input.withinHours ?? 24);

  return executor
    .select({ orderLineId: orderLine.id, storeId: orderLine.storeId })
    .from(orderLine)
    .where(
      and(
        sql`${orderLine.status} IN ('waitingForDelivery','waitingForPickup')`,
        sql`lower(${orderLine.period}) >= ${input.now.toISOString()}`,
        sql`lower(${orderLine.period}) <= ${until.toISOString()}`,
      ),
    )
    .limit(input.limit ?? 500);
}

/**
 * `cart-reminder` (Sunday 20:00 WIB): carts left with items in them.
 *
 * Only `active` carts — a `converted` one already became an order, and reminding someone
 * about a cart they checked out would be worse than saying nothing.
 */
export async function findAbandonedCarts(
  executor: Executor,
  input: { now: Date; idleHours?: number; limit?: number },
): Promise<{ cartId: string; renterId: string }[]> {
  const idleBefore = addHours(input.now, -(input.idleHours ?? 24));

  const rows = await executor
    .selectDistinct({ cartId: cart.id, renterId: cart.renterId })
    .from(cart)
    .innerJoin(cartLine, eq(cartLine.cartId, cart.id))
    .where(and(eq(cart.status, "active"), lte(cart.updatedAt, idleBefore)))
    .limit(input.limit ?? 500);

  return rows;
}

/**
 * Contact info for routing (§ notification adapters) — some job recipients are a
 * `storeId`, not a `user.id` (review of Fase 8's `waiting-for-delivery-notification`/
 * `reminder-send-product`, never fixed here, out of scope for this bucket), so `null`
 * is the expected, harmless result for those: routing falls back to in-app only.
 */
export type UserContact = { phone: string | null; email: string };

export async function getUserContact(executor: Executor, userId: string): Promise<UserContact | null> {
  const [row] = await executor.select({ phone: user.phone, email: user.email }).from(user).where(eq(user.id, userId));
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Sisa Fase 12 — the inbox itself. `recipientId` is either a `user.id` (renter-facing
// jobs) or a `store.id` (vendor-facing jobs — the storeId-as-recipient quirk documented
// on `notification.recipientId` and never fixed). A caller with several stores passes all
// their ids and gets one merged inbox; that is the ONLY reason these take an array.
// ---------------------------------------------------------------------------

export type NotificationRow = typeof notification.$inferSelect;

export async function listNotificationsForRecipients(
  executor: Executor,
  recipientIds: readonly string[],
  input: { limit?: number; cursor?: string } = {},
): Promise<{ notifications: NotificationRow[]; nextCursor: string | null }> {
  if (recipientIds.length === 0) return { notifications: [], nextCursor: null };
  const limit = input.limit ?? 30;

  const conditions = [inArray(notification.recipientId, [...recipientIds])];
  if (input.cursor) conditions.push(lte(notification.createdAt, new Date(Number(input.cursor))));

  const rows = await executor
    .select()
    .from(notification)
    .where(and(...conditions))
    .orderBy(desc(notification.createdAt))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? page[page.length - 1].createdAt.getTime().toString() : null;
  return { notifications: page, nextCursor };
}

export async function countUnreadNotifications(
  executor: Executor,
  recipientIds: readonly string[],
): Promise<number> {
  if (recipientIds.length === 0) return 0;
  const [row] = await executor
    .select({ total: sql<number>`count(*)::int` })
    .from(notification)
    .where(and(inArray(notification.recipientId, [...recipientIds]), isNull(notification.readAt)));
  return row?.total ?? 0;
}

export { gte };
