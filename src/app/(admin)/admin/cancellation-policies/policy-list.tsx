"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  deleteCancellationPolicyAction,
  deleteCancellationPolicyTierAction,
  updateCancellationPolicyAction,
  updateCancellationPolicyTierAction,
} from "./actions";

type TierRow = { id: string; minHoursBeforeStart: number; refundPercent: number };
type PolicyRow = { id: string; name: string; type: string; tiers: TierRow[] };

const POLICY_TYPES = ["no_cancellation", "immediate_14_days", "immediate_7_days", "last_minute"] as const;

function TierRowView({ tier }: { tier: TierRow }) {
  const router = useRouter();
  const [refundPercent, setRefundPercent] = useState(String(tier.refundPercent));
  const [pending, setPending] = useState(false);
  const dirty = refundPercent !== String(tier.refundPercent);

  async function save() {
    setPending(true);
    const result = await updateCancellationPolicyTierAction({ tierId: tier.id, refundPercent: Number(refundPercent) });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Tier diperbarui.");
    router.refresh();
  }

  async function remove() {
    setPending(true);
    const result = await deleteCancellationPolicyTierAction(tier.id);
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground">≥ {tier.minHoursBeforeStart} jam sebelum mulai</span>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          min={0}
          max={100}
          value={refundPercent}
          onChange={(e) => setRefundPercent(e.target.value)}
          className="w-20"
        />
        <span className="text-xs text-muted-foreground">%</span>
        {dirty && (
          <Button variant="outline" size="sm" disabled={pending} onClick={save}>
            Simpan
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={pending} onClick={remove}>
          Hapus
        </Button>
      </div>
    </div>
  );
}

export function PolicyList({ policies }: { policies: PolicyRow[] }) {
  const router = useRouter();
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [type, setType] = useState<(typeof POLICY_TYPES)[number]>("immediate_7_days");

  async function savePolicy(id: string) {
    setPendingId(id);
    const result = await updateCancellationPolicyAction({ policyId: id, name, type });
    setPendingId(null);
    if (!result.ok) return toast.error(result.error.message);
    toast.success("Kebijakan diperbarui.");
    setEditingId(null);
    router.refresh();
  }

  async function removePolicy(id: string) {
    setPendingId(id);
    const result = await deleteCancellationPolicyAction(id);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Kebijakan dihapus.");
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-3">
      {policies.map((policy) => (
        <Card key={policy.id}>
          <CardContent className="flex flex-col gap-2 py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                {editingId === policy.id ? (
                  <>
                    <Input value={name} onChange={(e) => setName(e.target.value)} className="w-44" />
                    <select className="h-8 rounded-lg border border-input bg-background px-2 text-xs" value={type} onChange={(e) => setType(e.target.value as typeof type)}>
                      {POLICY_TYPES.map((value) => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </>
                ) : <><span className="font-medium">{policy.name}</span><span className="text-xs text-muted-foreground">{policy.type}</span></>}
              </div>
              <div className="flex gap-2">
                {editingId === policy.id ? <Button variant="outline" size="sm" disabled={pendingId === policy.id || name.trim() === ""} onClick={() => savePolicy(policy.id)}>Simpan</Button> : <Button variant="outline" size="sm" onClick={() => { setEditingId(policy.id); setName(policy.name); setType(policy.type as typeof type); }}>Edit</Button>}
                <Button variant="outline" size="sm" disabled={pendingId === policy.id} onClick={() => removePolicy(policy.id)}>Hapus</Button>
              </div>
            </div>
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              {policy.tiers.length === 0 ? (
                <span className="text-xs text-muted-foreground">Belum ada tier — item dengan kebijakan ini tidak bisa direfund.</span>
              ) : (
                policy.tiers.map((tier) => <TierRowView key={tier.id} tier={tier} />)
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
