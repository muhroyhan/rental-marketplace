import type { notificationEntityTypeEnum } from "@/db/schema/notification";

export type NotificationEntityType = (typeof notificationEntityTypeEnum)["enumValues"][number];

/** What a notification points at. Both fields or neither — a type with no id links nowhere. */
export type NotificationEntity = {
  type: NotificationEntityType;
  id: string;
};

/** Which inbox is asking. Each page knows its own answer statically. */
export type NotificationAudience = "renter" | "vendor";

/**
 * Entity -> in-app path (audit U1.20).
 *
 * Pure and lookup-free, which is the whole reason each entity type names one page: the
 * sender already knew both the entity and the reader. A purely semantic `order_line` would
 * have forced the renter inbox to join `order_line -> order` on every render just to build
 * a href.
 *
 * `audience` guards against a row being rendered by the wrong inbox — it does not CHOOSE
 * the page. That distinction is why the withdrawal variants are split by scope: those
 * notifications are addressed to a user id and therefore always arrive in the renter inbox,
 * including the vendor-scope ones, so the reader cannot be what decides where they point.
 *
 * Returns `null` — never a guessed path — for a pair that does not belong to this audience,
 * and for the five Fase 8 cron reminders, which carry no entity at all. The inbox then
 * renders plain text, exactly as it did before this existed.
 */
export function notificationLinkFor(
  entity: NotificationEntity | null,
  audience: NotificationAudience,
): string | null {
  if (!entity) return null;

  switch (entity.type) {
    case "order":
      return audience === "renter" ? `/orders/${entity.id}` : null;
    case "order_line":
      return audience === "vendor" ? `/vendor/orders/${entity.id}` : null;
    // `withdrawal_request` has no detail page — the list is the destination, and the row is
    // right there in it. The id is still stored so a per-request page could link straight
    // to it later without a data migration.
    case "withdrawal_renter":
      return "/account/withdrawals";
    case "withdrawal_vendor":
      return "/vendor/withdrawals";
    default: {
      // Exhaustiveness: a new entity type becomes a compile error here rather than a
      // notification that silently stops linking.
      const unreachable: never = entity.type;
      return unreachable;
    }
  }
}

/** Row fields -> `NotificationEntity`. `null` unless BOTH columns are populated. */
export function notificationEntityOf(row: {
  entityType: NotificationEntityType | null;
  entityId: string | null;
}): NotificationEntity | null {
  if (!row.entityType || !row.entityId) return null;
  return { type: row.entityType, id: row.entityId };
}
