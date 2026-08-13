import { selectFleet, type Fleet } from "@/modules/delivery/policy";
import {
  DeliveryProviderError,
  type CreateShipmentRequest,
  type CreateShipmentResult,
  type DeliveryProvider,
  type ShipmentStatus,
} from "./types";

/**
 * Biteship's own status vocabulary, verified against their API reference
 * (biteship.com/en/docs/api/trackings/status) — 14 values, camelCase, courier-broker
 * specific ("courierNotFound" only makes sense for an aggregator matching multiple
 * couriers). None of these strings may leak past this file (plan §2's adapter
 * boundary) — `mapBiteshipStatus` is the one place that translates them.
 */
type BiteshipStatus =
  | "confirmed"
  | "allocated"
  | "pickingUp"
  | "picked"
  | "inTransit"
  | "droppingOff"
  | "returnInTransit"
  | "onHold"
  | "delivered"
  | "rejected"
  | "courierNotFound"
  | "returned"
  | "cancelled"
  | "disposed";

/**
 * Pre-pickup phases (confirmed/allocated/pickingUp) collapse into `requested` — plan §9
 * only needs to know "not picked up yet", not which broker-matching sub-step Biteship is
 * on. `droppingOff` folds into `in_transit` for the same reason. Every other Biteship
 * status keeps its own bucket because it is a genuinely different signal Fase 8 will want
 * to react to differently (a courier-not-found cancellation vs. a rejected delivery vs. a
 * temporary hold are not interchangeable).
 */
const STATUS_MAP: Record<BiteshipStatus, ShipmentStatus> = {
  confirmed: "requested",
  allocated: "requested",
  pickingUp: "requested",
  picked: "picked_up",
  inTransit: "in_transit",
  droppingOff: "in_transit",
  returnInTransit: "returning",
  onHold: "on_hold",
  delivered: "delivered",
  rejected: "failed",
  courierNotFound: "cancelled",
  returned: "returned",
  cancelled: "cancelled",
  disposed: "disposed",
};

export function mapBiteshipStatus(raw: string): ShipmentStatus {
  const mapped = STATUS_MAP[raw as BiteshipStatus];
  if (!mapped) {
    throw new DeliveryProviderError(`Status Biteship tidak dikenal: ${raw}`);
  }
  return mapped;
}

/**
 * Fleet tier (Fase 4's `selectFleet`) -> Biteship courier code. Illustrative, not
 * contractual: which courier partners are actually enabled on a Biteship account is a
 * business decision made in their dashboard, not something this code can discover. Aligns
 * with plan §2's own examples (GoSend/GrabExpress/Lalamove instant & same-day).
 */
const FLEET_TO_COURIER: Record<string, { company: string; type: string }> = {
  motor: { company: "gosend", type: "instant" },
  car: { company: "grab", type: "instant" },
  van: { company: "lalamove", type: "same_day" },
};

function courierFor(fleet: Fleet): { company: string; type: string } {
  return FLEET_TO_COURIER[fleet.id] ?? { company: "gosend", type: "instant" };
}

function selectFleetOrThrow(weightKg: number, volumeM3: number): Fleet {
  const fleet = selectFleet(weightKg, volumeM3);
  if (!fleet) {
    throw new DeliveryProviderError(`Tidak ada fleet yang muat untuk ${weightKg}kg / ${volumeM3}m3`);
  }
  return fleet;
}

type BiteshipCreateOrderResponse = {
  success: boolean;
  id: string;
  status: BiteshipStatus;
  courier?: { tracking_id?: string; waybill_id?: string; company?: string; type?: string };
};

type BiteshipGetOrderResponse = { id: string; status: BiteshipStatus };

/**
 * Real Biteship Sandbox/Live adapter (plan §2). Sandbox vs. live is determined entirely
 * by which API key is configured — Biteship uses one base URL
 * (`https://api.biteship.com/v1`) for both, with `biteship_test.`-prefixed keys routing to
 * sandbox (verified against their docs). `fetchImpl` is injectable so tests never touch
 * the network.
 */
export class BiteshipProvider implements DeliveryProvider {
  readonly name = "biteship" as const;

  constructor(
    private readonly config: {
      apiKey: string;
      baseUrl: string;
      fetchImpl?: typeof fetch;
    },
  ) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch(`${this.config.baseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        authorization: this.config.apiKey,
        ...init.headers,
      },
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new DeliveryProviderError(
        `Biteship ${init.method ?? "GET"} ${path} -> ${response.status}: ${body}`,
      );
    }

    return response.json() as Promise<T>;
  }

  async createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult> {
    const fleet = selectFleetOrThrow(request.weightKg, request.volumeM3);
    const courier = courierFor(fleet);

    const body = await this.request<BiteshipCreateOrderResponse>("/orders", {
      method: "POST",
      body: JSON.stringify({
        origin_contact_name: request.origin.name,
        origin_contact_phone: request.origin.phone,
        origin_address: request.origin.address,
        origin_postal_code: request.origin.postalCode,
        destination_contact_name: request.destination.name,
        destination_contact_phone: request.destination.phone,
        destination_address: request.destination.address,
        destination_postal_code: request.destination.postalCode,
        courier_company: courier.company,
        courier_type: courier.type,
        delivery_type: "now",
        items: [
          {
            name: request.itemDescription,
            value: Number(request.itemValue),
            quantity: 1,
            weight: Math.round(request.weightKg * 1000), // Biteship wants grams.
          },
        ],
      }),
    });

    return { providerReference: body.id, fleetId: fleet.id, status: mapBiteshipStatus(body.status) };
  }

  async getStatus(providerReference: string): Promise<ShipmentStatus> {
    const body = await this.request<BiteshipGetOrderResponse>(`/orders/${providerReference}`);
    return mapBiteshipStatus(body.status);
  }

  async cancelShipment(providerReference: string): Promise<void> {
    await this.request(`/orders/${providerReference}/cancel`, { method: "POST" });
  }
}
