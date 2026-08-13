import { NotificationChannelError, type NotificationChannelDriver, type NotificationPayload } from "./types";

/**
 * Real Resend driver (plan §2). Plain `fetch` against Resend's HTTP API rather than
 * pulling in the `resend` package — same "no new dependency unless justified" call the UI
 * plan made for `date-fns`/`zustand`. `fetchImpl` injectable, mirrors `BiteshipProvider`.
 */
export class ResendChannel implements NotificationChannelDriver {
  readonly name = "resend" as const;

  constructor(
    private readonly config: {
      apiKey: string;
      fromEmail: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  async send(payload: NotificationPayload): Promise<void> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        from: this.config.fromEmail,
        to: [payload.to],
        subject: payload.subject,
        text: payload.message,
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new NotificationChannelError(`Resend -> ${response.status}: ${body}`);
    }
  }
}
