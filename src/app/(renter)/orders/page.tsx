import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listOrdersForRenter } from "@/modules/order/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { OrderStatusBadge } from "@/components/renthub/order-status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = {
  title: "Pesanan Saya — RentHub",
  robots: { index: false, follow: false },
};

export default async function OrdersPage() {
  const session = await requireSession();
  const { orders } = await listOrdersForRenter(db, { renterId: session.user.id });

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Pesanan Saya</h1>

      {orders.length === 0 ? (
        <>
          <EmptyState title="Belum ada pesanan" description="Pesanan Anda akan muncul di sini." />
          <Button render={<Link href="/" />} className="w-fit">
            Mulai cari barang
          </Button>
        </>
      ) : (
        <div className="flex flex-col gap-3">
          {orders.map((order) => (
            <Link key={order.id} href={`/orders/${order.id}`}>
              <Card className="transition-colors hover:bg-muted">
                <CardContent className="flex items-center justify-between gap-4 py-4 text-sm">
                  <div className="flex flex-col gap-1">
                    <span className="font-medium">
                      {order.firstItemName}
                      {order.itemCount > 1 ? ` + ${order.itemCount - 1} lainnya` : ""}
                    </span>
                    <span className="text-xs text-muted-foreground">{formatJakarta(order.createdAt)}</span>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <OrderStatusBadge status={order.aggregateStatus} />
                    <span className="text-sm font-semibold">{formatRupiah(order.capturedTotal)}</span>
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
