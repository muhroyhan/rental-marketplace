import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { listOrdersForAdmin } from "@/modules/order/queries";
import { EmptyState } from "@/components/renthub/empty-state";
import { Card, CardContent } from "@/components/ui/card";
import { OrderStatusBadge, ORDER_STATUS_LABEL } from "@/components/renthub/order-status-badge";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import type { OrderLineStatus } from "@/modules/order/policy";
import { GuideAnchor } from "@/components/guide/guide-anchor";

export const metadata: Metadata = {
  title: "Order — Admin RentHub",
  robots: { index: false, follow: false },
};

const selectClass =
  "h-8 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none focus-visible:border-ring";

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; from?: string; to?: string; storeId?: string }>;
}) {
  await requireRole("admin");
  const { status, from, to, storeId } = await searchParams;

  const { orders } = await listOrdersForAdmin(db, {
    status: status as OrderLineStatus | undefined,
    storeId,
    from: from ? new Date(from) : undefined,
    to: to ? new Date(to) : undefined,
    limit: 50,
  });

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Order</h1>

      <form className="flex flex-wrap items-end gap-3" action="/admin/orders">
        <div className="flex flex-col gap-1">
          <label htmlFor="status" className="text-xs text-muted-foreground">
            Status
          </label>
          <select id="status" name="status" defaultValue={status ?? ""} className={selectClass + " w-52"}>
            <option value="">Semua status</option>
            {Object.entries(ORDER_STATUS_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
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
        <div className="flex flex-col gap-1">
          <label htmlFor="storeId" className="text-xs text-muted-foreground">
            Store ID
          </label>
          <Input id="storeId" name="storeId" defaultValue={storeId} className="w-52" placeholder="Filter per toko" />
        </div>
        <Button type="submit" variant="outline">
          Filter
        </Button>
      </form>

      {orders.length === 0 ? (
        <EmptyState title="Tidak ada order yang cocok" />
      ) : (
        <div className="flex flex-col gap-2">
          {orders.map((order) => (
            <Link key={order.id} href={`/admin/orders/${order.id}`}>
              <Card className="transition-colors hover:bg-muted">
                <CardContent className="flex items-center justify-between gap-4 py-3 text-sm">
                  <div className="flex flex-col">
                    <span className="font-medium">
                      {order.firstItemName}
                      {order.itemCount > 1 ? ` +${order.itemCount - 1} lainnya` : ""}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {order.renterName} · {order.storeNames.join(", ")} · {formatJakarta(order.createdAt)}
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="font-medium">{formatRupiah(order.capturedTotal)}</span>
                    <GuideAnchor id="order.status-aggregation" inline>
                      <OrderStatusBadge status={order.aggregateStatus} />
                    </GuideAnchor>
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
