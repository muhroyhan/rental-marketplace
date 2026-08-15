import type { Metadata } from "next";
import { requireSession } from "@/lib/session";
import { loadWithdrawalView } from "@/components/renthub/withdrawal-data";
import { WithdrawalManager } from "@/components/renthub/withdrawal-manager";

export const metadata: Metadata = {
  title: "Penarikan Saldo — RentHub",
  robots: { index: false, follow: false },
};

export default async function RenterWithdrawalsPage() {
  const session = await requireSession();
  // Renter scope: `scopeId` IS the user id, and `assertMayWithdraw` refuses any other pairing.
  const view = await loadWithdrawalView({
    scope: "renter",
    scopeId: session.user.id,
    userId: session.user.id,
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="font-heading text-2xl font-semibold">Penarikan Saldo</h1>
        <p className="text-sm text-muted-foreground">
          Saldo Platform dari refund, kredit sengketa, dan pengembalian deposit.
        </p>
      </div>
      <WithdrawalManager scope="renter" scopeId={session.user.id} {...view} />
    </div>
  );
}
