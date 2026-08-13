import type { NotificationEntity } from "../link";

/**
 * One interface, swappable drivers (plan §2's `NotificationChannel` row) — mirrors
 * `modules/delivery/adapters/types.ts`'s `DeliveryProvider` shape.
 */
export type NotificationPayload = {
  /** Phone number (whatsapp), email address (resend), or the app's own user id (in_app). */
  to: string;
  subject: string;
  message: string;
  /**
   * What this is about, for the in-app inbox to link to (audit U1.20). Only `InAppChannel`
   * persists it — WhatsApp and email deliver text into somebody else's client, where there
   * is no row to click. Optional because the Fase 8 cron reminders carry none.
   */
  entity?: NotificationEntity;
};

export interface NotificationChannelDriver {
  readonly name: "whatsapp" | "resend" | "in_app" | "log";
  send(payload: NotificationPayload): Promise<void>;
}

export class NotificationChannelError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "NotificationChannelError";
  }
}
