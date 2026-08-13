/** DB stores timestamptz in UTC; all business rules are evaluated in Asia/Jakarta (WIB, UTC+7, no DST). */
export const JAKARTA_TZ = "Asia/Jakarta";
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

/** Timezone every Inngest cron must be pinned to (plan §10). See `src/jobs/registry.ts`. */
export const CRON_TZ = JAKARTA_TZ;

export type JakartaParts = {
  year: number;
  /** 1-12, not the 0-11 that `Date` uses. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0=Sunday .. 6=Saturday, matching `store_hour.day_of_week`. */
  dayOfWeek: number;
};

/**
 * Jakarta wall-clock fields for an instant.
 *
 * Returns plain numbers, never a `Date`. The previous helper returned `new Date(t + 7h)`
 * so that `getUTC*` would read like Jakarta — but the object it handed back was an instant
 * seven hours in the future, and anything that compared or stored it was silently wrong
 * (review G3). Numbers cannot be misused that way.
 */
export function jakartaParts(date: Date): JakartaParts {
  const shifted = new Date(date.getTime() + JAKARTA_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

export function jakartaHour(date: Date): number {
  return jakartaParts(date).hour;
}

/**
 * `YYYY-MM-DD` in Jakarta. This is the calendar-day key idempotency records use — a UTC
 * date would put the boundary at 07:00 WIB, so a daily late fee charged at 09:00 WIB
 * could be charged again the "next day" that is still the same day locally (review F1).
 */
export function jakartaDateString(date: Date): string {
  const { year, month, day } = jakartaParts(date);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The instant at which a given Jakarta wall-clock moment occurs. Inverse of `jakartaParts`. */
export function fromJakarta(parts: {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
}): Date {
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour ?? 0,
    parts.minute ?? 0,
  );
  return new Date(asUtc - JAKARTA_OFFSET_MS);
}

/** Midnight Jakarta at the START of the day containing `date`. */
export function jakartaStartOfDay(date: Date): Date {
  const { year, month, day } = jakartaParts(date);
  return fromJakarta({ year, month, day });
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

export function addDays(date: Date, days: number): Date {
  return addHours(date, days * 24);
}

export function diffHours(a: Date, b: Date): number {
  return (a.getTime() - b.getTime()) / (60 * 60 * 1000);
}

export function isBefore(a: Date, b: Date): boolean {
  return a.getTime() < b.getTime();
}

export function formatJakarta(date: Date): string {
  return new Intl.DateTimeFormat("id-ID", {
    timeZone: JAKARTA_TZ,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}
