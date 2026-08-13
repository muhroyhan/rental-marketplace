"use client";

import { useEffect, useState } from "react";
import { formatJakarta } from "@/lib/time";

function remainingText(deadline: Date, now: Date): string {
  const ms = deadline.getTime() - now.getTime();
  if (ms <= 0) return "Waktu habis";

  const totalMinutes = Math.floor(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const seconds = Math.floor((ms % 60_000) / 1000);

  if (hours > 0) return `${hours} jam ${minutes} menit`;
  if (minutes > 0) return `${minutes} menit ${seconds} detik`;
  return `${seconds} detik`;
}

/**
 * Pure client-side ticker — it never polls the server. The deadline is a fixed instant the
 * page already rendered, so counting down to it is local work.
 */
export function CountdownTimer({ deadline }: { deadline: string }) {
  const deadlineDate = new Date(deadline);
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    const tick = () => setNow(new Date());
    // Deferred rather than called in the effect body: a synchronous setState here would
    // cascade an extra render on mount. The `0ms` timer still runs before the first paint's
    // successor, so the switch from absolute time to countdown is not visibly delayed.
    const immediate = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(immediate);
      clearInterval(timer);
    };
  }, []);

  return (
    <span title={formatJakarta(deadlineDate)}>
      {/* Until the first tick, render the absolute time so server and client HTML agree. */}
      {now === null ? formatJakarta(deadlineDate) : remainingText(deadlineDate, now)}
    </span>
  );
}
