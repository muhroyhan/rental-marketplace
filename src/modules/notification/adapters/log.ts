import type { NotificationChannelDriver, NotificationPayload } from "./types";

/**
 * Dev-default driver for whichever channel has no credentials configured (plan §2's
 * `LogChannel`) — mirrors `MockGateway`/`MockDeliveryProvider`'s role for a different kind
 * of integration. Records calls so tests can assert on them without a real WhatsApp/Resend
 * call ever leaving the process.
 */
export class LogChannel implements NotificationChannelDriver {
  readonly name = "log" as const;
  readonly calls: NotificationPayload[] = [];

  constructor(private readonly label: string = "notification") {}

  async send(payload: NotificationPayload): Promise<void> {
    this.calls.push(payload);
    console.info(`[${this.label}] to=${payload.to} subject=${payload.subject} message=${payload.message}`);
  }
}
