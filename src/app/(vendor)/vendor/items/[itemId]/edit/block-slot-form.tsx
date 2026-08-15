"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { blockSlotAction } from "@/app/(vendor)/actions";

export function BlockSlotForm({ itemId, quantity }: { itemId: string; quantity: number }) {
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [slotIndex, setSlotIndex] = useState("0");
  const [pending, setPending] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const startDate = new Date(start);
    const endDate = new Date(end);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || startDate >= endDate) {
      toast.error("Waktu mulai harus lebih awal dari waktu selesai.");
      return;
    }
    setPending(true);
    const result = await blockSlotAction({ itemId, slotIndex: Number(slotIndex), start: startDate.toISOString(), end: endDate.toISOString() });
    setPending(false);
    if (!result.ok) return toast.error(result.error.message);
    toast.success("Slot berhasil diblokir.");
    setStart("");
    setEnd("");
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <div className="w-full"><h2 className="font-semibold">Blokir tanggal</h2><p className="text-sm text-muted-foreground">Gunakan untuk servis, pemakaian internal, atau libur.</p></div>
      <label className="flex flex-col gap-1 text-sm">Mulai<Input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} required /></label>
      <label className="flex flex-col gap-1 text-sm">Selesai<Input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} required /></label>
      <label className="flex flex-col gap-1 text-sm">Slot (0–{quantity - 1})<Input type="number" min={0} max={quantity - 1} value={slotIndex} onChange={(e) => setSlotIndex(e.target.value)} required /></label>
      <Button type="submit" disabled={pending}>{pending ? "Memblokir..." : "Blokir slot"}</Button>
    </form>
  );
}
