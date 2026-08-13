import { describe, it, expect } from "vitest";
import { MockDeliveryProvider } from "./mock";
import { DeliveryProviderError } from "./types";

describe("MockDeliveryProvider — deterministic fake, no network (mirrors MockGateway)", () => {
  it("creates a shipment using selectFleet (Fase 4) to pick the tier", async () => {
    const provider = new MockDeliveryProvider();
    const result = await provider.createShipment({
      origin: { name: "Toko A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "Renter B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 5,
      volumeM3: 0.02,
      itemDescription: "Kamera",
      itemValue: 5_000_000n,
    });

    expect(result.fleetId).toBe("motor");
    expect(result.status).toBe("requested");
    expect(result.providerReference).toMatch(/^mock-/);
  });

  it("records every call for assertions, same role as MockGateway.calls", async () => {
    const provider = new MockDeliveryProvider();
    await provider.createShipment({
      origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 1,
      volumeM3: 0.01,
      itemDescription: "Barang",
      itemValue: 100_000n,
    });
    expect(provider.calls).toHaveLength(1);
  });

  it("rejects a shipment too heavy/large for any fleet — reuses selectFleet's own null case", async () => {
    const provider = new MockDeliveryProvider();
    await expect(
      provider.createShipment({
        origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
        destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
        weightKg: 999_999,
        volumeM3: 999,
        itemDescription: "Terlalu berat",
        itemValue: 0n,
      }),
    ).rejects.toThrow(DeliveryProviderError);
  });

  it("getStatus returns whatever was last set, cancelShipment moves it to cancelled", async () => {
    const provider = new MockDeliveryProvider();
    const { providerReference } = await provider.createShipment({
      origin: { name: "A", phone: "0800", address: "Jl. A", postalCode: "11111" },
      destination: { name: "B", phone: "0811", address: "Jl. B", postalCode: "22222" },
      weightKg: 1,
      volumeM3: 0.01,
      itemDescription: "Barang",
      itemValue: 100_000n,
    });

    expect(await provider.getStatus(providerReference)).toBe("requested");

    provider.setStatus(providerReference, "in_transit");
    expect(await provider.getStatus(providerReference)).toBe("in_transit");

    await provider.cancelShipment(providerReference);
    expect(await provider.getStatus(providerReference)).toBe("cancelled");
  });

  it("throws for an unknown reference rather than returning undefined", async () => {
    const provider = new MockDeliveryProvider();
    await expect(provider.getStatus("does-not-exist")).rejects.toThrow(DeliveryProviderError);
    await expect(provider.cancelShipment("does-not-exist")).rejects.toThrow(DeliveryProviderError);
  });
});
