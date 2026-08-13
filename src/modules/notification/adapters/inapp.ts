import type { Database } from "@/db/executor";
import { notification } from "@/db/schema/notification";
import type { NotificationChannelDriver, NotificationPayload } from "./types";

/**
 * Always-on channel (plan §2: "in-app dulu selalu") — persists to `notification` so a
 * future inbox UI (Fase 12, out of scope here) has real rows to read. Needs no
 * credentials, so unlike `whatsapp`/`resend` there is no mock fallback to choose between.
 */
export class InAppChannel implements NotificationChannelDriver {
  readonly name = "in_app" as const;

  constructor(private readonly db: Database) {}

  async send(payload: NotificationPayload): Promise<void> {
    await this.db.insert(notification).values({
      recipientId: payload.to,
      title: payload.subject,
      body: payload.message,
      // The only channel that stores this — see `NotificationPayload.entity` (audit U1.20).
      entityType: payload.entity?.type,
      entityId: payload.entity?.id,
    });
  }
}
