import { describe, it, expect, vi } from "vitest";
import { BiteshipProvider, mapBiteshipStatus } from "./biteship";
import { DeliveryProviderError } from "./types";

/** Every raw Biteship status this adapter is verified against (biteship.com/en/docs/api/trackings/status). */
const ALL_BITESHIP_STATUSES = [
  "confirmed",
  "allocated",
  "pickingUp",
  "picked",
  "inTransit",
  "droppingOff",
  "returnInTransit",
  "onHold",
  "delivered",
  "rejected",
  "courierNotFound",
  "returned",
  "cancelled",
  "disposed",
] as const;

describe("mapBiteshipStatus — Biteship's raw vocabulary never leaks past this file", () => {
  it("maps every one of Biteship's 14 documented statuses to an internal one", () => {
    for (const raw of ALL_BITESHIP_STATUSES) {
      expect(() => mapBiteshipStatus(raw)).not.toThrow();
    }
  });

  it("maps the courier lifecycle to plan §9's essential signals", () => {
    expect(mapBiteshipStatus("confirmed")).toBe("requested");
    expect(mapBiteshipStatus("allocated")).toBe("requested");
    expect(mapBiteshipStatus("pickingUp")).toBe("requested");
    expect(mapBiteshipStatus("picked")).toBe("picked_up");
    expect(mapBiteshipStatus("inTransit")).toBe("in_transit");
    expect(mapBiteshipStatus("droppingOff")).toBe("in_transit");
    expect(mapBiteshipStatus("delivered")).toBe("delivered");
  });

  it("keeps courierNotFound, rejected, and onHold as distinct signals, not lumped into one bucket", () => {
    expect(mapBiteshipStatus("courierNotFound")).toBe("cancelled");
    expect(mapBiteshipStatus("rejected")).toBe("failed");
    expect(mapBiteshipStatus("onHold")).toBe("on_hold");
    // Genuinely different signals for Fase 8 -> genuinely different internal statuses.
    expect(mapBiteshipStatus("courierNotFound")).not.toBe(mapBiteshipStatus("rejected"));
  });

  it("rejects an unrecognised status rather than silently defaulting", () => {
    expect(() => mapBiteshipStatus("some_future_biteship_status")).toThrow(DeliveryProviderError);
  });
});

describe("BiteshipProvider — real request shapes, no network (fetch injected)", () => {
  function fakeFetch(handler: (url: string, init?: RequestInit) => Response) {
    return vi.fn(async (url: string | URL, init?: RequestInit) => handler(String(url), init));
  }

  it("createShipment posts to /orders with the documented field names", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const fetchImpl = fakeFetch((url, init) => {
      capturedUrl = url;
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ success: true, id: "abc123", status: "confirmed" }),
        { status: 200 },
      );
    });

    const provider = new BiteshipProvider({
      apiKey: "biteship_test.fake",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const result = await provider.createShipment({
      origin: { name: "Toko A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "Renter B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 2,
      volumeM3: 0.02,
      itemDescription: "Kamera",
      itemValue: 5_000_000n,
    });

    expect(capturedUrl).toBe("https://api.biteship.com/v1/orders");
    expect(capturedBody.origin_address).toBe("Jl. A");
    expect(capturedBody.destination_postal_code).toBe("22222");
    expect(capturedBody.courier_company).toBe("gosend"); // motor tier
    expect((capturedBody.items as Array<{ weight: number }>)[0].weight).toBe(2000); // grams

    expect(result.providerReference).toBe("abc123");
    expect(result.fleetId).toBe("motor");
    expect(result.status).toBe("requested"); // mapped from "confirmed"
  });

  it("sends the API key in the bare `authorization` header, no Bearer prefix (verified against Biteship's docs)", async () => {
    let capturedAuth: string | undefined;
    const fetchImpl = fakeFetch((_url, init) => {
      capturedAuth = (init?.headers as Record<string, string>)?.authorization;
      return new Response(JSON.stringify({ success: true, id: "x", status: "confirmed" }), { status: 200 });
    });

    const provider = new BiteshipProvider({
      apiKey: "biteship_test.mykey",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.createShipment({
      origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 1,
      volumeM3: 0.01,
      itemDescription: "Barang",
      itemValue: 100_000n,
    });

    expect(capturedAuth).toBe("biteship_test.mykey");
  });

  it("getStatus fetches /orders/:id and maps the response status", async () => {
    let capturedUrl = "";
    const fetchImpl = fakeFetch((url) => {
      capturedUrl = url;
      return new Response(JSON.stringify({ id: "abc123", status: "droppingOff" }), { status: 200 });
    });

    const provider = new BiteshipProvider({
      apiKey: "k",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const status = await provider.getStatus("abc123");
    expect(capturedUrl).toBe("https://api.biteship.com/v1/orders/abc123");
    expect(status).toBe("in_transit");
  });

  it("cancelShipment posts to /orders/:id/cancel", async () => {
    let capturedUrl = "";
    let capturedMethod: string | undefined;
    const fetchImpl = fakeFetch((url, init) => {
      capturedUrl = url;
      capturedMethod = init?.method;
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const provider = new BiteshipProvider({
      apiKey: "k",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.cancelShipment("abc123");
    expect(capturedUrl).toBe("https://api.biteship.com/v1/orders/abc123/cancel");
    expect(capturedMethod).toBe("POST");
  });

  it("surfaces a non-OK response as DeliveryProviderError instead of throwing a raw fetch error", async () => {
    const fetchImpl = fakeFetch(() => new Response("Unauthorized", { status: 401 }));
    const provider = new BiteshipProvider({
      apiKey: "bad-key",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.getStatus("abc123")).rejects.toThrow(DeliveryProviderError);
  });

  it("selects car/van fleets for heavier shipments and maps to their courier codes", async () => {
    let capturedBody: Record<string, unknown> = {};
    const fetchImpl = fakeFetch((_url, init) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ success: true, id: "x", status: "confirmed" }), { status: 200 });
    });

    const provider = new BiteshipProvider({
      apiKey: "k",
      baseUrl: "https://api.biteship.com/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.createShipment({
      origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 150,
      volumeM3: 1,
      itemDescription: "Sofa kecil",
      itemValue: 1_000_000n,
    });

    expect(capturedBody.courier_company).toBe("grab"); // car tier
  });
});
