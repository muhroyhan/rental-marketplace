import { randomUUID } from "crypto";
import { selectFleet } from "@/modules/delivery/policy";
import { DeliveryProviderError, type CreateShipmentRequest, type CreateShipmentResult, type DeliveryProvider, type ShipmentStatus } from "./types";

/**
 * In-memory fake, scripted per reference — lets tests drive a shipment through any
 * status sequence deterministically, no network involved. Mirrors `MockGateway`
 * (Fase 5) — same role for a different provider.
 */
export class MockDeliveryProvider implements DeliveryProvider {
  readonly name = "mock" as const;

  private readonly shipments = new Map<string, ShipmentStatus>();
  readonly calls: CreateShipmentRequest[] = [];

  async createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult> {
    this.calls.push(request);

    const fleet = selectFleet(request.weightKg, request.volumeM3);
    if (!fleet) {
      throw new DeliveryProviderError(
        `Tidak ada fleet yang muat untuk ${request.weightKg}kg / ${request.volumeM3}m3`,
      );
    }

    const providerReference = `mock-${randomUUID()}`;
    this.shipments.set(providerReference, "requested");

    return { providerReference, fleetId: fleet.id, status: "requested" };
  }

  async getStatus(providerReference: string): Promise<ShipmentStatus> {
    const status = this.shipments.get(providerReference);
    if (!status) {
      throw new DeliveryProviderError(`Shipment tidak ditemukan: ${providerReference}`);
    }
    return status;
  }

  async cancelShipment(providerReference: string): Promise<void> {
    if (!this.shipments.has(providerReference)) {
      throw new DeliveryProviderError(`Shipment tidak ditemukan: ${providerReference}`);
    }
    this.shipments.set(providerReference, "cancelled");
  }

  /** Test-only hook: push this shipment to a status directly, as if the courier reported it. */
  setStatus(providerReference: string, status: ShipmentStatus): void {
    this.shipments.set(providerReference, status);
  }
}
