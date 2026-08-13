"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createCancellationPolicyTierAction } from "./actions";

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring";

export function TierForm({ policies }: { policies: { id: string; name: string }[] }) {
  const router = useRouter();
  const [policyId, setPolicyId] = useState(policies[0]?.id ?? "");
  const [minHours, setMinHours] = useState("0");
  const [refundPercent, setRefundPercent] = useState("100");
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!policyId) return;
    setPending(true);
    const result = await createCancellationPolicyTierAction({
      policyId,
      minHoursBeforeStart: Number(minHours),
      refundPercent: Number(refundPercent),
    });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Tier ditambahkan.");
    router.refresh();
  }

  if (policies.length === 0) {
    return <p className="text-sm text-muted-foreground">Buat kebijakan dulu sebelum menambah tier.</p>;
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor="tier-policy" className="text-xs text-muted-foreground">
          Kebijakan
        </label>
        <select id="tier-policy" className={selectClass} value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
          {policies.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="tier-hours" className="text-xs text-muted-foreground">
          Min. jam sebelum mulai sewa
        </label>
        <Input
          id="tier-hours"
          type="number"
          min={0}
          value={minHours}
          onChange={(e) => setMinHours(e.target.value)}
          className="w-40"
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="tier-refund" className="text-xs text-muted-foreground">
          % refund
        </label>
        <Input
          id="tier-refund"
          type="number"
          min={0}
          max={100}
          value={refundPercent}
          onChange={(e) => setRefundPercent(e.target.value)}
          className="w-28"
        />
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? "Menambah..." : "Tambah tier"}
      </Button>
    </form>
  );
}
