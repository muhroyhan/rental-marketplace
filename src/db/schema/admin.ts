import { pgTable, text, timestamp, jsonb } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";

/**
 * Insert-only accountability trail for admin actions (KYC review, item unpublish, user
 * ban, promo CRUD, ...). No FK to `user` — same reasoning as `notification.recipientId`:
 * an admin row surviving after the acting admin's own row is later removed is exactly the
 * record you want to keep, not lose to a cascade.
 */
export const auditLog = pgTable("audit_log", {
  id: text("id").primaryKey().$defaultFn(createId),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
