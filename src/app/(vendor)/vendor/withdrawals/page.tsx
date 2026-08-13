import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { loadWithdrawalView } from "@/components/renthub/withdrawal-data";
import { WithdrawalManager } from "@/components/renthub/withdrawal-manager";

export const metadata: Metadata = {
  title: "Pencairan Dana — Vendor RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorWithdrawalsPage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");
  // One store per owner is enforced at `/vendor/stores/new`, same assumption the dashboard
  // and item pages already make.
  const storeRow = stores[0];

  // Vendor scope: `scopeId` is the STORE id and the money lives in `vendor_available`.
  // `assertMayWithdraw` re-checks that this user owns that store.
  const view = await loadWithdrawalView({
    scope: "vendor",
    scopeId: storeRow.id,
    userId: session.user.id,
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Pencairan Dana</h1>
        <p className="text-sm text-muted-foreground">
          Dana {storeRow.name} yang sudah lepas dari masa sengketa.
        </p>
      </div>
      <WithdrawalManager scope="vendor" scopeId={storeRow.id} {...view} />
    </div>
  );
}
