"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createCancellationPolicyAction, type CreateCancellationPolicyInput } from "./actions";

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring";

const TYPE_LABELS: Record<CreateCancellationPolicyInput["type"], string> = {
  no_cancellation: "No Cancellation",
  immediate_14_days: "Immediate 14 Days",
  immediate_7_days: "Immediate 7 Days",
  last_minute: "Last Minute",
};

export function PolicyForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [type, setType] = useState<CreateCancellationPolicyInput["type"]>("immediate_7_days");
  const [pending, setPending] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    const result = await createCancellationPolicyAction({ name, type });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Kebijakan dibuat. Tambahkan tier di bawah.");
    setName("");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex items-end gap-2">
      <div className="flex flex-col gap-1">
        <label htmlFor="policy-name" className="text-xs text-muted-foreground">
          Nama kebijakan baru
        </label>
        <Input id="policy-name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor="policy-type" className="text-xs text-muted-foreground">
          Tipe
        </label>
        <select
          id="policy-type"
          className={selectClass}
          value={type}
          onChange={(e) => setType(e.target.value as CreateCancellationPolicyInput["type"])}
        >
          {Object.entries(TYPE_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" disabled={pending || name.trim() === ""}>
        {pending ? "Membuat..." : "Buat kebijakan"}
      </Button>
    </form>
  );
}
