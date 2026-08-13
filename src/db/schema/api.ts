import { pgTable, text, integer, jsonb, timestamp, uniqueIndex, pgEnum } from "drizzle-orm/pg-core";
import { createId } from "@/lib/id";
import { user } from "./identity";

/**
 * Fase 15 — request-level idempotency for `/api/v1` mutations.
 *
 * ## What this is NOT for
 *
 * It does not prevent duplicate orders: `checkout`'s cart guard already does that, and it was
 * probed rather than assumed — a second checkout of the same cart raises
 * `ConflictError("Cart ini sudah pernah di-checkout")`, sequentially and concurrently, leaving
 * exactly one order both times.
 *
 * ## What it IS for
 *
 * The retry that follows a NETWORK TIMEOUT. The first request succeeded server-side, the
 * response never arrived, and the client retries — and without this it receives a bare 409 with
 * no way to learn the `orderId` and `paymentIntentId` its own successful call produced. The
 * order exists and is unreachable: the client cannot proceed to payment and cannot distinguish
 * "I already did this" from "someone else converted my cart". Storing the response and
 * replaying it turns that dead end into the original answer.
 *
 * `(user_id, key)` is unique, not `key` alone: one caller's key must never collide with
 * another's, and a global namespace would let a guessed key leak someone else's response.
 */
export const idempotencyStateEnum = pgEnum("idempotency_state", ["in_progress", "completed"]);

export const apiIdempotency = pgTable(
  "api_idempotency",
  {
    id: text("id").primaryKey().$defaultFn(createId),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    /** Which endpoint claimed the key — the same key on a different route is a different operation. */
    endpoint: text("endpoint").notNull(),
    /**
     * Hash of the request body. A key replayed with DIFFERENT arguments is a client bug, and
     * silently returning the first response would hide it; this makes it a 409 instead.
     */
    requestHash: text("request_hash").notNull(),
    state: idempotencyStateEnum("state").notNull().default("in_progress"),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("api_idempotency_user_key_unique").on(table.userId, table.key)],
);
