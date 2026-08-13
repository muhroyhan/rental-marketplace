"use client";

import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import type { Period } from "@/modules/availability/period";
import { getAvailableQtyAction } from "./availability-actions";

function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Controlled: the parent owns the `Period` so it can submit it (add-to-cart) while this
 * component owns only the live availability lookup. `Period` is the one rental-window shape
 * used across every module — no parallel `{from,to}` type.
 *
 * The query is keyed on the period, so React Query caches per range and refetches only when
 * the renter actually changes a date.
 */
export function AvailabilityDateRangePicker({
  itemId,
  period,
  onPeriodChange,
  onAvailabilityChange,
}: {
  itemId: string;
  period: Period;
  onPeriodChange: (period: Period) => void;
  onAvailabilityChange?: (qty: number | null, pending: boolean) => void;
}) {
  const invalidPeriod = period.start.getTime() >= period.end.getTime();

  const { data: qty, isFetching } = useQuery({
    queryKey: ["available-qty", itemId, period.start.toISOString(), period.end.toISOString()],
    queryFn: async () => {
      const result = await getAvailableQtyAction({ itemId, period });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    enabled: !invalidPeriod,
  });

  useEffect(() => {
    onAvailabilityChange?.(invalidPeriod ? null : (qty ?? null), invalidPeriod || isFetching);
  }, [invalidPeriod, isFetching, onAvailabilityChange, qty]);

  function updateBound(bound: "start" | "end", value: string) {
    const next = new Date(value);
    if (Number.isNaN(next.getTime())) return;
    onPeriodChange({ ...period, [bound]: next });
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border p-4">
      <div className="grid grid-cols-2 gap-3">
        <Field>
          <FieldLabel htmlFor="rental-start">Mulai sewa</FieldLabel>
          <Input
            id="rental-start"
            type="datetime-local"
            value={toLocalInputValue(period.start)}
            onValueChange={(value) => updateBound("start", value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="rental-end">Selesai sewa</FieldLabel>
          <Input
            id="rental-end"
            type="datetime-local"
            value={toLocalInputValue(period.end)}
            onValueChange={(value) => updateBound("end", value)}
          />
        </Field>
      </div>
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {invalidPeriod
          ? "Waktu selesai harus setelah waktu mulai."
          : isFetching
            ? "Mengecek ketersediaan..."
            : qty === undefined
              ? ""
              : qty > 0
                ? `Tersedia ${qty} unit untuk periode ini`
                : "Stok habis untuk periode ini"}
      </p>
    </div>
  );
}
