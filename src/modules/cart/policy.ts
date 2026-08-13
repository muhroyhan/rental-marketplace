import { periodsOverlap, type Period } from "@/modules/availability/period";
import { findFleet, type Fleet } from "@/modules/delivery/policy";

/**
 * "Periode sewa sama" (plan §6) means exact equality, not merely overlap — two lines
 * whose rentals overlap but start/end at different instants still ship separately.
 */
export function periodsEqual(a: Period, b: Period): boolean {
  return a.start.getTime() === b.start.getTime() && a.end.getTime() === b.end.getTime();
}

export type CombineCandidateLine = {
  storeId: string;
  destinationAddressId: string;
  fleetId: string;
  period: Period;
  weightKg: number;
  volumeM3: number;
};

export type CombineRejectionReason =
  | "different_store"
  | "different_destination"
  | "different_courier"
  | "different_period"
  | "exceeds_fleet_capacity"
  | "unknown_fleet";

export type CombineResult =
  | { ok: true; fleet: Fleet; totalWeightKg: number; totalVolumeM3: number }
  | { ok: false; reasons: readonly CombineRejectionReason[] };

/**
 * Plan §6's 5 combine-delivery conditions, evaluated together so a caller always gets
 * every reason a set of lines cannot ship as one group — not just the first one hit.
 *
 * Capacity (condition 5) is checked against the ONE fleet the lines already share
 * (`fleetId`), never re-selected upward: `selectFleet` only ever suggests a tier for a
 * single line that has not chosen one yet (see `modules/delivery/policy`). Silently
 * upgrading an existing group to a bigger vehicle when it grows would change a delivery
 * fee the renter already saw quoted.
 */
export function canCombineDelivery(
  lines: readonly CombineCandidateLine[],
  fleets: readonly Fleet[] | undefined = undefined,
): CombineResult {
  if (lines.length === 0) {
    return { ok: false, reasons: ["different_store"] };
  }

  const reasons: CombineRejectionReason[] = [];
  const [first, ...rest] = lines;

  if (rest.some((line) => line.storeId !== first.storeId)) reasons.push("different_store");
  if (rest.some((line) => line.destinationAddressId !== first.destinationAddressId)) {
    reasons.push("different_destination");
  }
  if (rest.some((line) => line.fleetId !== first.fleetId)) reasons.push("different_courier");
  if (rest.some((line) => !periodsEqual(line.period, first.period))) {
    reasons.push("different_period");
  }

  const totalWeightKg = lines.reduce((sum, line) => sum + line.weightKg, 0);
  const totalVolumeM3 = lines.reduce((sum, line) => sum + line.volumeM3, 0);

  // Only meaningful once the group has agreed on ONE fleet; skip if it already hasn't.
  if (reasons.length === 0) {
    const fleet = findFleet(first.fleetId, fleets);
    if (!fleet) {
      reasons.push("unknown_fleet");
    } else if (totalWeightKg > fleet.maxWeightKg || totalVolumeM3 > fleet.maxVolumeM3) {
      reasons.push("exceeds_fleet_capacity");
    }
  }

  if (reasons.length > 0) return { ok: false, reasons };

  const fleet = findFleet(first.fleetId, fleets)!;
  return { ok: true, fleet, totalWeightKg, totalVolumeM3 };
}

/** Whether `line` could join an already-formed group without recomputing anything else. */
export function canJoinGroup(
  group: { storeId: string; destinationAddressId: string; fleetId: string; period: Period },
  line: { storeId: string; destinationAddressId: string; period: Period },
): boolean {
  return (
    group.storeId === line.storeId &&
    group.destinationAddressId === line.destinationAddressId &&
    periodsEqual(group.period, line.period)
  );
}

export { periodsOverlap };
