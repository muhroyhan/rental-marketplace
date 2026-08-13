import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Database } from "@/db/executor";
import { notification, notificationDispatch } from "@/db/schema/notification";
import { jakartaDateString } from "@/lib/time";
import { sqlStateOf, SQLSTATE } from "@/modules/availability/policy";
import { env } from "@/env";
import { getUserContact } from "./queries";
import type { NotificationEntity } from "./link";
import { InAppChannel } from "./adapters/inapp";
import { WhatsAppCloudChannel } from "./adapters/whatsapp";
import { ResendChannel } from "./adapters/resend";
import { LogChannel } from "./adapters/log";
import type { NotificationChannelDriver } from "./adapters/types";

/**
 * Where a notification goes. Plan §2 mandates priority routing — in-app first, email
 * next, WhatsApp only for critical time-sensitive events — because WA bills per message.
 * Fase 8 only needs the channel recorded; the routing itself is Fase 12.
 */
export type NotificationChannel = "in_app" | "email" | "whatsapp";

/**
 * A dedupe key that recurs on a Jakarta calendar-day boundary.
 *
 * Deliberately NOT a UTC date: the boundary would land at 07:00 WIB, so a reminder sent at
 * 08:00 WIB and retried at 08:00 WIB "the next UTC day" would be treated as a different
 * day and sent twice (review F1/G1).
 */
export function dailyDedupeKey(jobName: string, subjectId: string, now: Date): string {
  return `${jobName}:${subjectId}:${jakartaDateString(now)}`;
}

export function onceDedupeKey(jobName: string, subjectId: string): string {
  return `${jobName}:${subjectId}`;
}

export type DispatchResult = { sent: boolean; reason?: "duplicate" };

/**
 * Send exactly once per `dedupeKey` (review E1).
 *
 * The claim is inserted BEFORE `send` runs, and a `23505` means someone already claimed
 * it — so a duplicate never reaches the provider. That ordering makes this at-most-once
 * for the provider and at-least-once only for the caller's own bookkeeping, which is the
 * right way round when each send costs money: Inngest's `step.run` memoises a step's
 * result but re-executes a step that failed after its side effect landed, so "insert
 * afterwards" would still let a duplicate WhatsApp message out.
 *
 * The trade-off is honest and worth naming: if `send` throws after the claim is committed,
 * the message is NOT retried. For reminders that is the correct bias — a reminder that
 * silently did not arrive is a far smaller problem than one the renter is billed for
 * twice, and the next day's run covers it anyway.
 */
export async function dispatchOnce(
  db: Database,
  input: {
    dedupeKey: string;
    channel: NotificationChannel;
    recipientId?: string;
    send: () => Promise<void>;
  },
): Promise<DispatchResult> {
  try {
    await db.insert(notificationDispatch).values({
      dedupeKey: input.dedupeKey,
      channel: input.channel,
      recipientId: input.recipientId,
    });
  } catch (error) {
    if (sqlStateOf(error) === SQLSTATE.UNIQUE_VIOLATION) return { sent: false, reason: "duplicate" };
    throw error;
  }

  await input.send();
  return { sent: true };
}

export async function wasDispatched(db: Database, dedupeKey: string): Promise<boolean> {
  const rows = await db
    .select({ id: notificationDispatch.id })
    .from(notificationDispatch)
    .where(eq(notificationDispatch.dedupeKey, dedupeKey));
  return rows.length > 0;
}

/**
 * Default driver for Fase 8: log only (plan §2's `LogChannel`). Real WhatsApp/Resend
 * drivers sit behind `NotificationChannel` in Fase 12 — what matters now is that every
 * job routes through `dispatchOnce`, so swapping the driver cannot reintroduce duplicates.
 */
export function logChannelSend(message: string): () => Promise<void> {
  return async () => {
    console.info(`[notification] ${message}`);
  };
}

/** Mock unless real credentials are configured — same "sandbox kalau gratis" rule as `delivery.getDefaultProvider`. */
export function getDefaultWhatsAppChannel(): NotificationChannelDriver {
  if (env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID) {
    return new WhatsAppCloudChannel({
      accessToken: env.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
      baseUrl: env.WHATSAPP_API_BASE_URL,
    });
  }
  return new LogChannel("whatsapp");
}

export function getDefaultEmailChannel(): NotificationChannelDriver {
  if (env.RESEND_API_KEY) {
    return new ResendChannel({ apiKey: env.RESEND_API_KEY, fromEmail: env.RESEND_FROM_EMAIL });
  }
  return new LogChannel("email");
}

/**
 * "How urgent is this, and is it worth WhatsApp's per-message bill?" (plan §2). `critical`
 * covers the handful of time-sensitive utility events the plan names by example (due-date
 * reminders); everything else is `normal`. This is the one place that decision is made —
 * callers pick a category, not a channel list.
 */
export type NotificationCategory = "critical" | "normal";

/**
 * Routes one notification through plan §2's priority order: in-app always, then EITHER
 * WhatsApp (critical) OR email (normal) — never both, and never WhatsApp for a `normal`
 * event, because that is exactly the "blast WA for everything" the plan says to avoid.
 *
 * Each channel gets its OWN dedupe key (`{dedupeKeyBase}:{channel}`), not one shared key —
 * `notification_dispatch.dedupe_key` is globally unique, so reusing the same key for the
 * in-app write and the secondary channel would make the second call collide with the
 * first and silently report "duplicate".
 *
 * A `recipientId` that resolves to no contact (or a contact missing the field the category
 * needs — e.g. `waiting-for-delivery-notification` passing a `storeId`, review E1's jobs
 * were never fixed to resolve store -> owner) degrades to in-app only, not an error.
 */
export async function sendNotification(
  db: Database,
  input: {
    recipientId: string;
    category: NotificationCategory;
    subject: string;
    message: string;
    dedupeKeyBase: string;
    /** What the in-app row should link to (audit U1.20). Omitted by the Fase 8 cron reminders. */
    entity?: NotificationEntity;
  },
): Promise<{ inApp: DispatchResult; secondary: DispatchResult | null }> {
  const inApp = await dispatchOnce(db, {
    dedupeKey: `${input.dedupeKeyBase}:in_app`,
    channel: "in_app",
    recipientId: input.recipientId,
    send: () =>
      new InAppChannel(db).send({
        to: input.recipientId,
        subject: input.subject,
        message: input.message,
        entity: input.entity,
      }),
  });

  const contact = await getUserContact(db, input.recipientId);
  let secondary: DispatchResult | null = null;

  if (input.category === "critical" && contact?.phone) {
    const phone = contact.phone;
    secondary = await dispatchOnce(db, {
      dedupeKey: `${input.dedupeKeyBase}:whatsapp`,
      channel: "whatsapp",
      recipientId: input.recipientId,
      send: () => getDefaultWhatsAppChannel().send({ to: phone, subject: input.subject, message: input.message }),
    });
  } else if (input.category === "normal" && contact?.email) {
    const email = contact.email;
    secondary = await dispatchOnce(db, {
      dedupeKey: `${input.dedupeKeyBase}:email`,
      channel: "email",
      recipientId: input.recipientId,
      send: () => getDefaultEmailChannel().send({ to: email, subject: input.subject, message: input.message }),
    });
  }

  return { inApp, secondary };
}

// ---------------------------------------------------------------------------
// Sisa Fase 12 — inbox mutations. `recipientIds` (not a single id) because a caller may
// hold several: today that only happens for a vendor with multiple stores, but the shape
// costs nothing and matches `listNotificationsForRecipients`'s own signature.
// ---------------------------------------------------------------------------

/** Guarded UPDATE, not read-then-write — a notification that does not belong to the caller's recipients simply does not match. */
export async function markNotificationRead(
  db: Database,
  input: { notificationId: string; recipientIds: readonly string[]; now?: Date },
): Promise<boolean> {
  if (input.recipientIds.length === 0) return false;
  const now = input.now ?? new Date();

  const updated = await db
    .update(notification)
    .set({ readAt: now })
    .where(
      and(
        eq(notification.id, input.notificationId),
        inArray(notification.recipientId, [...input.recipientIds]),
        isNull(notification.readAt),
      ),
    )
    .returning({ id: notification.id });

  return updated.length > 0;
}

export async function markAllNotificationsRead(
  db: Database,
  input: { recipientIds: readonly string[]; now?: Date },
): Promise<number> {
  if (input.recipientIds.length === 0) return 0;
  const now = input.now ?? new Date();

  const updated = await db
    .update(notification)
    .set({ readAt: now })
    .where(and(inArray(notification.recipientId, [...input.recipientIds]), isNull(notification.readAt)))
    .returning({ id: notification.id });

  return updated.length;
}
