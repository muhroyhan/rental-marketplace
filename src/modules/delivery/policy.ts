import type { Rupiah } from "@/lib/money";

/**
 * A courier vehicle capacity tier. Real integration (Biteship, aggregating GoSend /
 * GrabExpress / Lalamove) is Fase 7 — this is the seeded local data plan §2 calls for
 * ("tabel fleet jadi data lokal yang di-seed, bukan hasil scraping harian"), kept as a
 * pure function input rather than a DB table so it stays trivially unit-testable.
 */
export type Fleet = {
  id: string;
  name: string;
  maxWeightKg: number;
  maxVolumeM3: number;
  /** Flat quote for using this tier. Real per-distance pricing is Biteship's job later. */
  baseFee: Rupiah;
};

export const DEFAULT_FLEETS: readonly Fleet[] = [
  { id: "motor", name: "Motor", maxWeightKg: 20, maxVolumeM3: 0.1, baseFee: 15_000n },
  { id: "car", name: "Mobil", maxWeightKg: 300, maxVolumeM3: 2, baseFee: 60_000n },
  { id: "van", name: "Van", maxWeightKg: 1000, maxVolumeM3: 6, baseFee: 150_000n },
];

export function findFleet(
  fleetId: string,
  fleets: readonly Fleet[] = DEFAULT_FLEETS,
): Fleet | null {
  return fleets.find((fleet) => fleet.id === fleetId) ?? null;
}

/**
 * Auto-suggest the cheapest fleet tier that can carry `weightKg`/`volumeM3` (plan §6).
 *
 * This is a SUGGESTION for a single line that has not picked a courier yet — it is not
 * how an existing combine-delivery group's capacity is checked. A group's condition 5
 * ("total berat ≤ kapasitas kurir") is a fixed check against the ONE fleet its lines
 * already agreed on (see `modules/cart/policy.canCombineDelivery`); it must not silently
 * upgrade to a bigger vehicle just because the total grew, since that would change a fee
 * the renter already saw quoted.
 */
export function selectFleet(
  weightKg: number,
  volumeM3: number,
  fleets: readonly Fleet[] = DEFAULT_FLEETS,
): Fleet | null {
  const fitting = fleets.filter(
    (fleet) => weightKg <= fleet.maxWeightKg && volumeM3 <= fleet.maxVolumeM3,
  );
  if (fitting.length === 0) return null;

  // Cheapest tier that still fits — never over-provision a van for a motor-sized parcel.
  return fitting.reduce((best, fleet) => (fleet.baseFee < best.baseFee ? fleet : best));
}

export function fitsFleet(fleet: Fleet, weightKg: number, volumeM3: number): boolean {
  return weightKg <= fleet.maxWeightKg && volumeM3 <= fleet.maxVolumeM3;
}
