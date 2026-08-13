"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/renthub/empty-state";
import { createUnitAction, deleteUnitAction, updateUnitAction } from "./actions";

export function UnitManager({ units }: { units: { id: string; name: string }[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [pending, setPending] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");

  async function onUpdate(id: string) {
    setPendingId(id);
    const result = await updateUnitAction({ unitId: id, name: editName });
    setPendingId(null);
    if (!result.ok) return toast.error(result.error.message);
    toast.success("Satuan diperbarui.");
    setEditingId(null);
    router.refresh();
  }

  async function onCreate(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    const result = await createUnitAction({ name });
    setPending(false);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    toast.success("Satuan dibuat.");
    setName("");
    router.refresh();
  }

  async function onDelete(id: string) {
    setPendingId(id);
    const result = await deleteUnitAction(id);
    setPendingId(null);
    if (!result.ok) {
      toast.error(result.error.message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-6">
      <form onSubmit={onCreate} className="flex items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor="unit-name" className="text-xs text-muted-foreground">
            Nama satuan baru (mis. &quot;unit&quot;, &quot;set&quot;)
          </label>
          <Input id="unit-name" value={name} onChange={(e) => setName(e.target.value)} className="w-56" />
        </div>
        <Button type="submit" disabled={pending || name.trim() === ""}>
          {pending ? "Menambah..." : "Tambah satuan"}
        </Button>
      </form>

      {units.length === 0 ? (
        <EmptyState title="Belum ada satuan" />
      ) : (
        <div className="flex flex-col gap-2">
          {units.map((unit) => (
            <Card key={unit.id}>
              <CardContent className="flex items-center justify-between py-3">
                {editingId === unit.id ? <Input value={editName} onChange={(e) => setEditName(e.target.value)} className="w-56" /> : <span>{unit.name}</span>}
                <div className="flex gap-2">
                  {editingId === unit.id ? <Button variant="outline" size="sm" disabled={pendingId === unit.id || editName.trim() === ""} onClick={() => onUpdate(unit.id)}>Simpan</Button> : <Button variant="outline" size="sm" onClick={() => { setEditingId(unit.id); setEditName(unit.name); }}>Edit</Button>}
                  <Button variant="outline" size="sm" disabled={pendingId === unit.id} onClick={() => onDelete(unit.id)}>Hapus</Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
