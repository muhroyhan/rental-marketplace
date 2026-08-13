import { NotificationChannelError, type NotificationChannelDriver, type NotificationPayload } from "./types";

type WhatsAppSendResponse = { messages?: { id: string }[] };

/**
 * Real WhatsApp Cloud API driver (plan §2). `fetchImpl` injectable so tests never touch
 * the network — mirrors `BiteshipProvider`.
 *
 * Sends a plain text message. Meta requires a pre-approved template for anything sent
 * outside a customer-initiated 24h window, which every "utility" notification here is —
 * plan §2 flags this billing category explicitly. Swapping `text` for a `template` payload
 * once real templates are approved in a WhatsApp Business account is a body-shape change
 * only; nothing above this file needs to know.
 */
export class WhatsAppCloudChannel implements NotificationChannelDriver {
  readonly name = "whatsapp" as const;

  constructor(
    private readonly config: {
      accessToken: string;
      phoneNumberId: string;
      baseUrl: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(payload: NotificationPayload): Promise<void> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch(`${this.config.baseUrl}/${this.config.phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${this.config.accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: payload.to,
        type: "text",
        text: { body: `${payload.subject}\n\n${payload.message}` },
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new NotificationChannelError(`WhatsApp Cloud API -> ${response.status}: ${body}`);
    }

    await (response.json() as Promise<WhatsAppSendResponse>);
  }
}
