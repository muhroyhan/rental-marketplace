import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { getOrderForAdmin } from "@/modules/order/queries";
import { OrderStatusBadge } from "@/components/renthub/order-status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";

export const metadata: Metadata = {
  title: "Detail Order — Admin RentHub",
  robots: { index: false, follow: false },
};

export default async function AdminOrderDetailPage({ params }: { params: Promise<{ orderId: string }> }) {
  await requireRole("admin");
  const { orderId } = await params;
  const order = await getOrderForAdmin(db, orderId);
  if (!order) notFound();

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Order {order.id}</h1>
          <p className="text-sm text-muted-foreground">
            {order.renterName} ({order.renterEmail}) · {formatJakarta(order.createdAt)}
          </p>
        </div>
        <OrderStatusBadge status={order.aggregateStatus} />
      </div>

      <Card>
        <CardContent className="flex flex-col gap-1 py-4 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Total tertagih</span>
            <span className="font-medium">{formatRupiah(order.capturedTotal)}</span>
          </div>
          {order.promoDiscount > 0n && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Diskon promo</span>
              <span>{formatRupiah(order.promoDiscount)}</span>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Order line ({order.lines.length})</h2>
        {order.lines.map((line) => (
          <Card key={line.id}>
            <CardContent className="flex flex-col gap-2 py-4 text-sm">
              <div className="flex items-center justify-between">
                <div>
                  <span className="font-medium">{line.itemName}</span>
                  <span className="ml-2 text-xs text-muted-foreground">{line.storeName}</span>
                </div>
                <OrderStatusBadge status={line.status} />
              </div>
              <div className="grid grid-cols-2 gap-1 text-xs text-muted-foreground sm:grid-cols-4">
                <span>Qty: {line.qty}</span>
                <span>{formatJakarta(line.period.start)} — {formatJakarta(line.period.end)}</span>
                <span>Sewa: {formatRupiah(line.rentSubtotal)}</span>
                <span>Deposit: {formatRupiah(line.depositTotal)}</span>
              </div>
              {line.cancelReason && (
                <p className="text-xs text-destructive">Alasan: {line.cancelReason}</p>
              )}
              {line.disputeWindowEndsAt && (
                <p className="text-xs text-muted-foreground">
                  Jendela dispute sampai {formatJakarta(line.disputeWindowEndsAt)}
                </p>
              )}

              {line.statusHistory.length > 0 && (
                <div className="mt-2 flex flex-col gap-1 border-t border-border pt-2">
                  {line.statusHistory.map((entry, i) => (
                    <div key={i} className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        {entry.fromStatus ? `${entry.fromStatus} → ` : ""}
                        {entry.toStatus}
                        {entry.reason ? ` (${entry.reason})` : ""}
                      </span>
                      <span>{formatJakarta(entry.createdAt)}</span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}
