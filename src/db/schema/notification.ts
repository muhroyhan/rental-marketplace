import { pgEnum, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";

/**
 * "This message was already sent" — the minimum Fase 8's five notification jobs need to
 * be safe under Inngest retries (review E1).
 *
 * `step.run()` memoises a step's RESULT across retries, but the guarantee is
 * at-least-once at the step boundary: a step that fails AFTER the provider accepted the
 * message is re-executed, and the message goes out twice. WhatsApp Business API bills per
 * message (plan §2), so a duplicate costs real money, not just annoyance.
 *
 * The full `notification` / `notification_delivery` model from plan §4 is Fase 12; this is
 * deliberately just the dedupe ledger, and Fase 12 can grow around it. Enforcement is the
 * unique index, not handler discipline — same choice as `webhook_event` (review C4).
 */
export const notificationDispatch = pgTable(
  "notification_dispatch",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    /**
     * `{jobName}:{subjectId}[:{period}]`. The period segment is what lets a recurring
     * reminder fire again tomorrow while still being idempotent today — and it must be a
     * JAKARTA calendar date, not UTC, or the day boundary lands 7 hours off and a
     * reminder can go out twice around midnight WIB (review G1).
     */
    dedupeKey: text("dedupe_key").notNull(),
    channel: text("channel").notNull(),
    recipientId: text("recipient_id"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("notification_dispatch_dedupe_key_unique").on(table.dedupeKey)],
);

/**
 * What a notification is ABOUT, so the inbox can link to it (audit U1.20).
 *
 * Semantic, not a URL: storing a path would bake today's routing into permanent rows and
 * rot the moment a route moves. `notificationLinkFor` (modules/notification/link.ts) turns
 * a pair into a path, and it is the only place that mapping exists.
 *
 * Each variant names ONE page, because the same underlying event reaches the two sides
 * through different ones — a dispute is `/orders/{orderId}` for the renter and
 * `/vendor/orders/{orderLineId}` for the vendor. The sender always knows both the entity
 * and who it is telling, so it records the pair that identifies one destination, and the
 * resolver expands it with no database lookup.
 */
export const notificationEntityTypeEnum = pgEnum("notification_entity_type", [
  /** `entity_id` = `order.id` — the renter's own order detail page. */
  "order",
  /** `entity_id` = `order_line.id` — the vendor's own order-line page. */
  "order_line",
  /**
   * `entity_id` = `withdrawal_request.id`. Split by SCOPE, not by reader: a withdrawal
   * notification is addressed to the requesting USER either way (a store id would reach no
   * contact — decision record 0006's Fase 8 quirk), so a vendor payout's failure lands in
   * the renter inbox and still has to link to `/vendor/withdrawals`. One `withdrawal`
   * variant resolved against the reader would send it to `/account/withdrawals` — the wrong
   * ledger, and a page where the failed payout is not listed at all.
   */
  "withdrawal_renter",
  "withdrawal_vendor",
]);

/**
 * The in-app channel's actual mailbox — what makes "in-app" a real delivered channel
 * instead of a synonym for the `LogChannel` dev fallback. No FK to `user` (mirrors
 * `notificationDispatch.recipientId`): some callers pass a `storeId` here today (Fase 8's
 * vendor-facing jobs never resolved store -> owner), so a hard FK would reject those rows.
 */
export const notification = pgTable("notification", {
  id: text("id").primaryKey().$defaultFn(createId),
  recipientId: text("recipient_id").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  /**
   * Nullable, and staying that way: the five Fase 8 cron reminders predate this and are
   * deliberately untouched (they keep rendering as plain text). A notification with no
   * entity is a valid notification, not a broken one.
   *
   * No FK for the same reason `recipient_id` has none — `entity_id` points at three
   * different tables depending on `entity_type`, which a single FK cannot express.
   */
  entityType: notificationEntityTypeEnum("entity_type"),
  entityId: text("entity_id"),
  readAt: timestamp("read_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
