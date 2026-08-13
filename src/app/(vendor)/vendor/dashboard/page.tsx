import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listStoresForOwner } from "@/modules/catalog/queries";
import { listOrderLinesForVendor } from "@/modules/order/queries";
import { vendorAvailableBalance, vendorPendingBalance } from "@/modules/order/settlement";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/renthub/empty-state";
import { OrderStatusBadge } from "@/components/renthub/order-status-badge";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { StoreLocationEditor } from "./store-location-editor";

export const metadata: Metadata = {
  title: "Dashboard Vendor — RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorDashboardPage() {
  const session = await requireSession();
  const stores = await listStoresForOwner(db, session.user.id);
  if (stores.length === 0) redirect("/vendor/stores/new");
  const storeRow = stores[0];

  const [available, pending, { lines: needsAttention }] = await Promise.all([
    vendorAvailableBalance(db, storeRow.id),
    vendorPendingBalance(db, storeRow.id),
    listOrderLinesForVendor(db, { vendorUserId: session.user.id, status: "awaitingConfirmation", limit: 5 }),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold">{storeRow.name}</h1>
        <p className="text-sm text-muted-foreground">
          {storeRow.city}, {storeRow.province}
        </p>
      </div>

      <StoreLocationEditor storeId={storeRow.id} latitude={storeRow.latitude} longitude={storeRow.longitude} />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Saldo tersedia</span>
            <span className="text-xl font-semibold">{formatRupiah(available)}</span>
            {/* Audit U1.16 — this card used to show money with no way to move it. */}
            <Link href="/vendor/withdrawals" className="text-xs text-primary hover:underline">
              Cairkan dana
            </Link>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Saldo tertahan</span>
            <span className="text-xl font-semibold">{formatRupiah(pending)}</span>
            <span className="text-xs text-muted-foreground">Dicairkan setelah pesanan selesai</span>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Butuh perhatian</h2>
          <Link href="/vendor/orders" className="text-sm text-primary hover:underline">
            Lihat semua pesanan
          </Link>
        </div>

        {needsAttention.length === 0 ? (
          <EmptyState title="Belum ada aktivitas" description="Pesanan baru akan muncul di sini." />
        ) : (
          <div className="flex flex-col gap-2">
            {needsAttention.map((line) => (
              <Link key={line.id} href={`/vendor/orders/${line.id}`}>
                <Card className="transition-colors hover:bg-muted">
                  <CardContent className="flex items-center justify-between gap-4 py-3 text-sm">
                    <div className="flex flex-col">
                      <span className="font-medium">{line.itemName}</span>
                      <span className="text-xs text-muted-foreground">
                        {line.renterName} · {formatJakarta(line.createdAt)}
                      </span>
                    </div>
                    <OrderStatusBadge status={line.status} />
                  </CardContent>
                </Card>
              </Link>
            ))}
          </div>
        )}
      </div>

      <Button render={<Link href="/vendor/items/new" />} className="w-fit">
        Tambah item baru
      </Button>
    </div>
  );
}
