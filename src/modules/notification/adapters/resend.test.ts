import { describe, it, expect, vi } from "vitest";
import { ResendChannel } from "./resend";
import { NotificationChannelError } from "./types";

describe("ResendChannel — real request shape, no network (fetch injected)", () => {
  function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
    return vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init));
  }

  it("posts to Resend's /emails endpoint with the configured from address", async () => {
    let capturedUrl = "";
    let capturedAuth: string | undefined;
    let capturedBody: Record<string, unknown> = {};
    const fetchImpl = fakeFetch((url, init) => {
      capturedUrl = url;
      capturedAuth = (init?.headers as Record<string, string>)?.authorization;
      capturedBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
    });

    const channel = new ResendChannel({
      apiKey: "fake-key",
      fromEmail: "notifications@renthub.local",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await channel.send({ to: "renter@example.local", subject: "Keranjang menunggu", message: "Masih ada barang" });

    expect(capturedUrl).toBe("https://api.resend.com/emails");
    expect(capturedAuth).toBe("Bearer fake-key");
    expect(capturedBody.from).toBe("notifications@renthub.local");
    expect(capturedBody.to).toEqual(["renter@example.local"]);
    expect(capturedBody.subject).toBe("Keranjang menunggu");
  });

  it("surfaces a non-OK response as NotificationChannelError instead of throwing a raw fetch error", async () => {
    const fetchImpl = fakeFetch(() => new Response("Bad Request", { status: 400 }));
    const channel = new ResendChannel({
      apiKey: "bad-key",
      fromEmail: "notifications@renthub.local",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(channel.send({ to: "x@example.local", subject: "x", message: "y" })).rejects.toThrow(
      NotificationChannelError,
    );
  });
});
