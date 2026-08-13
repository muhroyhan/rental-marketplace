import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listCancellationPoliciesWithTiers } from "@/modules/catalog/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { PolicyForm } from "./policy-form";
import { TierForm } from "./tier-form";
import { PolicyList } from "./policy-list";

export const metadata: Metadata = {
  title: "Kebijakan Pembatalan — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminCancellationPoliciesPage() {
  await requireRole("admin");
  const policies = await listCancellationPoliciesWithTiers(db);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Kebijakan Pembatalan</h1>
        <p className="text-sm text-muted-foreground">
          §7.1 — matriks refund disimpan sebagai data supaya bisa diubah tanpa deploy. Mengubah % di sini langsung berlaku untuk pembatalan berikutnya.
        </p>
      </div>

      <PolicyForm />
      <TierForm policies={policies.map((p) => ({ id: p.id, name: p.name }))} />

      {policies.length === 0 ? (
        <EmptyState title="Belum ada kebijakan pembatalan" />
      ) : (
        <PolicyList policies={policies} />
      )}
    </div>
  );
}
