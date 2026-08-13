import { fromJakarta, jakartaDateString, jakartaParts } from "@/lib/time";

/** One weekday's opening hours. Mirrors `store_hour`; `null` times mean the row says nothing. */
export type StoreHour = {
  /** 0=Sunday .. 6=Saturday. */
  dayOfWeek: number;
  /** `HH:MM` or `HH:MM:SS` Jakarta wall-clock, as Postgres `time` returns it. */
  opensAt: string | null;
  closesAt: string | null;
  isClosed: boolean;
};

/** A specific calendar date that overrides the weekly pattern. Mirrors `store_hour_override`. */
export type StoreHourOverride = {
  /** `YYYY-MM-DD`, Jakarta. */
  date: string;
  isClosed: boolean;
};

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

/** `HH:MM[:SS]` -> minutes past midnight. */
function parseTimeToMinutes(value: string): number {
  const [h, m] = value.split(":");
  return Number(h) * 60 + Number(m ?? 0);
}

type DayWindow = { openMs: number; closeMs: number } | null;

/**
 * The open window of one Jakarta calendar day, as absolute instants.
 *
 * A holiday override wins over the weekly pattern outright — that is the whole point of
 * having one. A weekday with no `store_hour` row is treated as CLOSED rather than
 * open-all-day: for auto-cancel the conservative reading is "the vendor had no chance to
 * act", so unknown hours must not silently burn a renter's deadline.
 */
function windowForDay(
  hours: readonly StoreHour[],
  overrides: readonly StoreHourOverride[],
  dayStart: Date,
): DayWindow {
  const dateKey = jakartaDateString(dayStart);
  const override = overrides.find((o) => o.date === dateKey);
  if (override?.isClosed) return null;

  const { dayOfWeek, year, month, day } = jakartaParts(dayStart);
  const rule = hours.find((h) => h.dayOfWeek === dayOfWeek);
  if (!rule || rule.isClosed || !rule.opensAt || !rule.closesAt) return null;

  const openMinutes = parseTimeToMinutes(rule.opensAt);
  const closeMinutes = parseTimeToMinutes(rule.closesAt);
  if (closeMinutes <= openMinutes) return null; // Degenerate or overnight — treated as closed.

  return {
    openMs: fromJakarta({ year, month, day, hour: 0, minute: openMinutes }).getTime(),
    closeMs: fromJakarta({ year, month, day, hour: 0, minute: closeMinutes }).getTime(),
  };
}

/**
 * How many OPEN hours of this store elapse between two instants (plan §9's "jam buka toko
 * saja" for standard bookings).
 *
 * Pure and I/O-free — the store's weekly hours and holiday overrides are passed in, so
 * this is unit-testable in isolation. It walks Jakarta calendar days because that is the
 * unit the rules are written in; walking UTC days would slice a business day in two at
 * 07:00 local and quietly miscount every deadline.
 *
 * Returns 0 when `to <= from`; never negative.
 */
export function openHoursBetween(
  hours: readonly StoreHour[],
  overrides: readonly StoreHourOverride[],
  from: Date,
  to: Date,
): number {
  if (to.getTime() <= from.getTime()) return 0;

  let total = 0;
  const { year, month, day } = jakartaParts(from);
  let cursor = fromJakarta({ year, month, day });

  // Hard stop so a bad input (or a decade-long range) can never spin forever.
  for (let guard = 0; guard < 4000 && cursor.getTime() < to.getTime(); guard += 1) {
    const window = windowForDay(hours, overrides, cursor);
    if (window) {
      const start = Math.max(window.openMs, from.getTime());
      const end = Math.min(window.closeMs, to.getTime());
      if (end > start) total += (end - start) / MS_PER_HOUR;
    }
    cursor = new Date(cursor.getTime() + MS_PER_DAY);
  }

  return total;
}

/**
 * The latest instant `t <= from` such that `openHoursBetween(t, from) >= hours`.
 *
 * This is what makes the open-hours rule expressible as a real SQL predicate: rather than
 * computing a per-row deadline in TypeScript (which a `WHERE` clause cannot re-check
 * atomically), the job converts "24 open-hours have passed" into a plain cutoff instant
 * and the guarded UPDATE compares an immutable anchor column against it (review A2/A5).
 *
 * Returns `null` when the store simply has not been open that long yet — meaning nothing
 * is overdue, so the job should select nothing.
 */
export function openHoursCutoff(
  hours: readonly StoreHour[],
  overrides: readonly StoreHourOverride[],
  from: Date,
  targetHours: number,
): Date | null {
  if (targetHours <= 0) return from;

  let remaining = targetHours;
  const { year, month, day } = jakartaParts(from);
  let cursor = fromJakarta({ year, month, day });

  for (let guard = 0; guard < 4000; guard += 1) {
    const window = windowForDay(hours, overrides, cursor);
    if (window) {
      const end = Math.min(window.closeMs, from.getTime());
      const start = window.openMs;
      if (end > start) {
        const available = (end - start) / MS_PER_HOUR;
        if (available >= remaining) {
          return new Date(end - remaining * MS_PER_HOUR);
        }
        remaining -= available;
      }
    }
    cursor = new Date(cursor.getTime() - MS_PER_DAY);
  }

  return null;
}

/** Weekly hours in the shape the engine wants, for a store that is open every day. */
export function alwaysOpen(opensAt = "00:00", closesAt = "23:59"): StoreHour[] {
  return Array.from({ length: 7 }, (_, dayOfWeek) => ({
    dayOfWeek,
    opensAt,
    closesAt,
    isClosed: false,
  }));
}
