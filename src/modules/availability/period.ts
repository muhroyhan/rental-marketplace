import { ValidationError } from "@/lib/errors";

/** A rental window. Always half-open: `start` is included, `end` is not (review A3). */
export type Period = { start: Date; end: Date };

/**
 * Serialise to the Postgres `tstzrange` literal with explicit `[)` bounds.
 *
 * The bound marker is written out rather than relying on `tstzrange(a,b)`'s default so
 * that reading the stored value tells you the convention. `reservation_period_halfopen`
 * rejects anything else at the DB level.
 */
export function toRangeLiteral(period: Period): string {
  assertValidPeriod(period);
  return `[${period.start.toISOString()},${period.end.toISOString()})`;
}

export function fromRangeLiteral(literal: string): Period {
  const match = /^\[([^,]+),([^)]+)\)$/.exec(literal.replace(/"/g, ""));
  if (!match) throw new ValidationError(`Not a half-open tstzrange literal: ${literal}`);
  return { start: new Date(match[1]), end: new Date(match[2]) };
}

export function assertValidPeriod(period: Period): void {
  if (Number.isNaN(period.start.getTime()) || Number.isNaN(period.end.getTime())) {
    throw new ValidationError("Period bounds must be valid dates");
  }
  if (period.start.getTime() >= period.end.getTime()) {
    throw new ValidationError("Period start must be strictly before end");
  }
}

/**
 * Half-open overlap. Touching endpoints do NOT overlap: a rental ending 12:00 and one
 * starting 12:00 are compatible, which is the whole point of pinning `[)` (review A3).
 */
export function periodsOverlap(a: Period, b: Period): boolean {
  return a.start.getTime() < b.end.getTime() && b.start.getTime() < a.end.getTime();
}

export function durationHours(period: Period): number {
  return (period.end.getTime() - period.start.getTime()) / (60 * 60 * 1000);
}
