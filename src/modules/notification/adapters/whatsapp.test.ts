import { describe, it, expect, vi } from "vitest";
import { WhatsAppCloudChannel } from "./whatsapp";
import { NotificationChannelError } from "./types";

describe("WhatsAppCloudChannel — real request shape, no network (fetch injected)", () => {
  function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
    return vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init));
  }

  it("posts a text message to {baseUrl}/{phoneNumberId}/messages with a Bearer token", async () => {
    let capturedUrl = "";
    let capturedAuth: string | undefined;
    let capturedBody: Record<string, unknown> = {};
    const fetchImpl = fakeFetch((url, init) => {
      capturedUrl = url;
      capturedAuth = (init?.headers as Record<string, string>)?.authorization;
      capturedBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 });
    });

    const channel = new WhatsAppCloudChannel({
      accessToken: "fake-token",
      phoneNumberId: "1234567890",
      baseUrl: "https://graph.facebook.com/v21.0",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await channel.send({ to: "+6281234567890", subject: "Sewa berakhir", message: "Sewa Anda berakhir 24 jam lagi" });

    expect(capturedUrl).toBe("https://graph.facebook.com/v21.0/1234567890/messages");
    expect(capturedAuth).toBe("Bearer fake-token");
    expect(capturedBody.messaging_product).toBe("whatsapp");
    expect(capturedBody.to).toBe("+6281234567890");
    expect((capturedBody.text as { body: string }).body).toContain("Sewa Anda berakhir 24 jam lagi");
  });

  it("surfaces a non-OK response as NotificationChannelError instead of throwing a raw fetch error", async () => {
    const fetchImpl = fakeFetch(() => new Response("Unauthorized", { status: 401 }));
    const channel = new WhatsAppCloudChannel({
      accessToken: "bad-token",
      phoneNumberId: "1234567890",
      baseUrl: "https://graph.facebook.com/v21.0",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(channel.send({ to: "+62800", subject: "x", message: "y" })).rejects.toThrow(NotificationChannelError);
  });
});
