import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { StoreForm } from "./store-form";

export const metadata: Metadata = {
  title: "Buat Toko — RentHub",
  robots: { index: false, follow: false },
};

export default async function NewStorePage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  // Reachable by any signed-in user — "vendor" is a capability, not a signup choice.
  // Onboarding only — a vendor who already has a store belongs on the dashboard, not here.
  if (stores.length > 0) redirect("/vendor/dashboard");

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Buat Toko</h1>
        <p className="text-sm text-muted-foreground">Lengkapi profil toko sebelum menambahkan item.</p>
      </div>
      <StoreForm />
    </div>
  );
}
