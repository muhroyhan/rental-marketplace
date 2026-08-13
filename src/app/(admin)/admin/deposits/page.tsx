import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listDepositSettlements } from "@/modules/dispute/service";
import { EmptyState } from "@/components/renthub/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = {
  title: "Deposit History — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminDepositsPage({
  searchParams,
}: {
  searchParams: Promise<{ orderId?: string; from?: string; to?: string }>;
}) {
  await requireRole("admin");
  const { orderId, from, to } = await searchParams;

  const settlements = await listDepositSettlements(db, {
    orderId,
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
  });

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">Deposit History</h1>
        <p className="text-sm text-muted-foreground">§7.2 — setiap resolusi dispute yang pernah memecah deposit.</p>
      </div>

      <form className="flex flex-wrap items-end gap-3" action="/admin/deposits">
        <div className="flex flex-col gap-1">
          <label htmlFor="orderId" className="text-xs text-muted-foreground">
            Order ID
          </label>
          <Input id="orderId" name="orderId" defaultValue={orderId} className="w-56" />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="from" className="text-xs text-muted-foreground">
            Dari tanggal
          </label>
          <Input id="from" name="from" type="date" defaultValue={from} className="w-40" />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="to" className="text-xs text-muted-foreground">
            Sampai tanggal
          </label>
          <Input id="to" name="to" type="date" defaultValue={to} className="w-40" />
        </div>
        <Button type="submit" variant="outline">
          Filter
        </Button>
      </form>

      {settlements.length === 0 ? (
        <EmptyState title="Belum ada resolusi dispute yang tercatat" />
      ) : (
        <div className="flex flex-col gap-2">
          {settlements.map((row) => (
            <Card key={row.id}>
              <CardContent className="flex flex-col gap-2 py-3 text-sm">
                <div className="flex items-center justify-between">
                  <Link href={`/admin/orders/${row.orderId}`} className="font-medium text-primary hover:underline">
                    {row.itemName}
                  </Link>
                  <span className="text-xs text-muted-foreground">{formatJakarta(row.createdAt)}</span>
                </div>
                <div className="grid grid-cols-2 gap-1 text-xs text-muted-foreground sm:grid-cols-4">
                  <span>Ke vendor: {formatRupiah(row.depositToVendor)}</span>
                  <span>Ke renter: {formatRupiah(row.depositToRenter)}</span>
                  <span>Potongan vendor: {formatRupiah(row.vendorDeduction)}</span>
                  <span>admin={row.decidedByAdminId}</span>
                </div>
                {(row.unrecoveredVendorClaim > 0n || row.unrecoveredRenterClaim > 0n) && (
                  <p className="text-xs text-destructive">
                    Tidak tertutupi: vendor {formatRupiah(row.unrecoveredVendorClaim)}, renter{" "}
                    {formatRupiah(row.unrecoveredRenterClaim)}
                  </p>
                )}
                {row.note && <p className="text-xs text-muted-foreground">Catatan: {row.note}</p>}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
