import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { renterReservedBalance, renterSpendableBalance } from "@/modules/ledger/service";
import { blockingDebt } from "@/modules/withdrawal/service";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";

export const metadata: Metadata = {
  title: "Saldo & Tagihan — RentHub",
  robots: { index: false, follow: false },
};

/**
 * Audit U1.4 — before this page existed, `debt_claim` had zero references anywhere in
 * `src/app`. A late fee could open or grow one (`overdue.ts`'s `openOrGrowDebtClaim`) with
 * no notification, and the first a renter ever learned of it was `capturedTotal +
 * debtAmount` billed silently inside the NEXT checkout's payment intent — a total that
 * changed for a reason the checkout screen never explained.
 *
 * Reuses exactly the three read functions already reviewed for this: `renterSpendableBalance`
 * / `renterReservedBalance` (ledger/service, Fase 5) and `blockingDebt` (withdrawal/service,
 * extracted from `assertMayWithdraw` in Gelombang 3a). No new predicate for "what counts as
 * debt" — that definition lives in exactly one place, the partial unique index
 * `debt_claim_one_open` and the states it names (`outstanding`, `attached`).
 */
export default async function BalancePage() {
  const session = await requireSession();

  const [spendable, reserved, debt] = await Promise.all([
    renterSpendableBalance(db, session.user.id),
    renterReservedBalance(db, session.user.id),
    blockingDebt(db, session.user.id),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="font-heading text-2xl font-semibold">Saldo & Tagihan</h1>
        <p className="text-sm text-muted-foreground">
          Saldo Platform dari refund, kredit sengketa, dan pengembalian deposit.
        </p>
      </div>

      {debt !== null && (
        <Card className="border-destructive/40 bg-destructive/10">
          <CardContent className="flex flex-col gap-1 py-4 text-sm">
            <span className="font-semibold text-destructive">
              Ada tagihan tertunggak: {formatRupiah(debt)}
            </span>
            <span className="text-muted-foreground">
              Ini akan otomatis dipotong dari saldo Anda, atau ditambahkan ke total checkout
              berikutnya bila saldo belum cukup untuk melunasinya.
            </span>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Saldo bisa dipakai</span>
            <span className="text-xl font-semibold">{formatRupiah(spendable)}</span>
            {spendable < 0n && (
              <span className="text-xs text-destructive">
                Negatif — jumlah ini adalah tagihan Anda, bukan saldo yang bisa dibelanjakan.
              </span>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Sedang dipakai</span>
            <span className="text-xl font-semibold">{formatRupiah(reserved)}</span>
            <span className="text-xs text-muted-foreground">
              Dikunci untuk checkout yang sedang berjalan
            </span>
          </CardContent>
        </Card>
      </div>

      <nav className="flex flex-col gap-2 text-sm">
        <Link className="text-primary underline underline-offset-4" href="/account/withdrawals">
          Tarik saldo
        </Link>
        <Link className="text-primary underline underline-offset-4" href="/orders">
          Riwayat pesanan
        </Link>
      </nav>
    </div>
  );
}
