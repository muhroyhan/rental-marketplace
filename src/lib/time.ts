/** DB stores timestamptz in UTC; all business rules are evaluated in Asia/Jakarta (WIB, UTC+7, no DST). */
export const JAKARTA_TZ = "Asia/Jakarta";
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

export function toJakarta(date: Date): Date {
  return new Date(date.getTime() + JAKARTA_OFFSET_MS);
}

export function jakartaHour(date: Date): number {
  return toJakarta(date).getUTCHours();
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
