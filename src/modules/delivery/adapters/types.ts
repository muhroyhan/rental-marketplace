/**
 * One interface, swappable drivers (plan §2). Every field here is provider-agnostic —
 * `Shipment Status` is OUR vocabulary (`@/db/schema/delivery`'s `shipmentStatusEnum`),
 * never a raw string from whichever courier aggregator sits behind the adapter. A second
 * courier provider added later only has to implement this interface and a
 * provider-specific status mapping; nothing above `modules/delivery/service.ts` changes.
 */
export type ShipmentStatus =
  | "requested"
  | "picked_up"
  | "in_transit"
  | "on_hold"
  | "delivered"
  | "failed"
  | "cancelled"
  | "returning"
  | "returned"
  | "disposed";

/**
 * How far along the happy path each status is. Used to reject a status that would move a
 * shipment BACKWARDS (review B3).
 *
 * Biteship sends neither an event id nor a timestamp (verified against their docs in
 * Fase 7), so nothing in the payload tells us whether a delivery is fresh or a replay
 * arriving out of order. A late `inTransit` landing after `delivered` would otherwise
 * un-deliver the shipment — and once Fase 8 derives `order_line.status` from this, it
 * would un-start a rental.
 *
 * Terminal outcomes share the top rank: `cancelled`, `failed`, `returned` and `disposed`
 * can legitimately arrive at ANY point (a courier can fail a pickup as easily as a
 * drop-off), so they are never treated as regressions.
 */
const STATUS_RANK: Record<ShipmentStatus, number> = {
  requested: 0,
  picked_up: 1,
  in_transit: 2,
  on_hold: 2, // A pause mid-transit, not a step back.
  delivered: 3,
  returning: 4,
  returned: 5,
  cancelled: 5,
  failed: 5,
  disposed: 5,
};

const TERMINAL_SHIPMENT_STATUSES: readonly ShipmentStatus[] = [
  "delivered",
  "cancelled",
  "failed",
  "returned",
  "disposed",
];

export function isTerminalShipmentStatus(status: ShipmentStatus): boolean {
  return TERMINAL_SHIPMENT_STATUSES.includes(status);
}

/** May a shipment move from `from` to `to`? Same status = yes (idempotent no-op). */
export function canAdvanceShipment(from: ShipmentStatus, to: ShipmentStatus): boolean {
  if (from === to) return true;
  // Nothing leaves a terminal state — a delivered parcel does not go back on the road.
  if (isTerminalShipmentStatus(from) && from !== "delivered") return false;
  if (from === "delivered" && !["returning", "returned", "disposed"].includes(to)) return false;
  return STATUS_RANK[to] >= STATUS_RANK[from];
}

export type ShipmentContact = {
  name: string;
  phone: string;
  address: string;
  postalCode: string;
};

export type CreateShipmentRequest = {
  origin: ShipmentContact;
  destination: ShipmentContact;
  /** Total for the whole shipment (already qty-multiplied) — matches `selectFleet`'s units. */
  weightKg: number;
  volumeM3: number;
  itemDescription: string;
  /** Declared value, e.g. for insurance — Biteship's `items[].value`. */
  itemValue: bigint;
};

export type CreateShipmentResult = {
  providerReference: string;
  /** Which `Fleet` tier (`modules/delivery/policy`, Fase 4) the adapter booked. */
  fleetId: string;
  status: ShipmentStatus;
};

export interface DeliveryProvider {
  readonly name: "biteship" | "mock";
  createShipment(request: CreateShipmentRequest): Promise<CreateShipmentResult>;
  getStatus(providerReference: string): Promise<ShipmentStatus>;
  cancelShipment(providerReference: string): Promise<void>;
}

export class DeliveryProviderError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "DeliveryProviderError";
  }
}
