"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { OrderStatusBadge, ORDER_STATUS_LABEL } from "@/components/renthub/order-status-badge";
import { DisputePanel } from "@/components/renthub/dispute-panel";
import { ReschedulePanel } from "@/components/renthub/reschedule-panel";
import { ItemReviewPanel } from "@/components/renthub/review-panel";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { canTransition } from "@/modules/order/policy";
import { getOrderStatusAction } from "./actions";
import { CancelLineDialog } from "./cancel-line-dialog";
import { allLinesTerminal, type SerializedOrder } from "./types";

const SHIPMENT_STATUS_LABEL: Record<string, string> = {
  requested: "Diminta",
  picked_up: "Diambil kurir",
  in_transit: "Dalam perjalanan",
  on_hold: "Tertahan",
  delivered: "Terkirim",
  failed: "Gagal",
  cancelled: "Dibatalkan",
  returning: "Dalam perjalanan kembali",
  returned: "Sudah kembali",
  disposed: "Dibuang",
};

export function OrderDetailView({ initialOrder }: { initialOrder: SerializedOrder }) {
  const { data, refetch } = useQuery({
    queryKey: ["order-status", initialOrder.id],
    queryFn: async () => {
      const result = await getOrderStatusAction(initialOrder.id);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    initialData: initialOrder,
    // UI plan §12: 20s while any line is still active, stop once every line is terminal.
    refetchInterval: (query) => {
      const order = query.state.data;
      if (!order) return 20_000;
      return allLinesTerminal(order) ? false : 20_000;
    },
  });

  const order = data ?? initialOrder;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-between rounded-xl bg-card p-4 ring-1 ring-foreground/10">
        <div>
          <p className="text-sm text-muted-foreground">Order #{order.id.slice(0, 8)}</p>
          <p className="text-sm text-muted-foreground">{formatJakarta(new Date(order.createdAt))}</p>
        </div>
        <div className="flex flex-col items-end gap-1">
          <OrderStatusBadge status={order.aggregateStatus} />
          <span className="font-semibold">{formatRupiah(BigInt(order.capturedTotal))}</span>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        {order.lines.map((line) => {
          const lineTotal =
            BigInt(line.rentSubtotal) +
            BigInt(line.renterFee) +
            BigInt(line.deliveryFee) +
            BigInt(line.depositTotal);
          const cancellable = canTransition(line.status, "cancelled");

          return (
            <Card key={line.id}>
              <CardContent className="flex flex-col gap-3 py-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <Link href={`/items/${line.itemSlug}`} className="font-medium hover:underline">
                      {line.itemName}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      <Link href={`/stores/${line.storeSlug}`} className="hover:underline">
                        {line.storeName}
                      </Link>{" "}
                      · {line.qty} unit
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {formatJakarta(new Date(line.periodStart))} → {formatJakarta(new Date(line.periodEnd))}
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <OrderStatusBadge status={line.status} />
                    <span className="text-sm font-semibold">{formatRupiah(lineTotal)}</span>
                    {cancellable && (
                      <CancelLineDialog
                        orderId={order.id}
                        orderLineId={line.id}
                        itemName={line.itemName}
                        onCancelled={() => refetch()}
                      />
                    )}
                  </div>
                </div>

                {/*
                  Audit U1.15 — this used to be a bare countdown to a deadline the renter
                  had no way to act on. `DisputePanel` renders the same clock attached to
                  the button it was counting down to.
                */}
                <DisputePanel
                  orderLineId={line.id}
                  orderId={order.id}
                  status={line.status}
                  disputeWindowEndsAt={line.disputeWindowEndsAt}
                  dispute={line.dispute}
                  depositSettlement={line.depositSettlement}
                  onChanged={() => refetch()}
                />

                <ReschedulePanel
                  orderLineId={line.id}
                  orderId={order.id}
                  status={line.status}
                  periodStart={line.periodStart}
                  periodEnd={line.periodEnd}
                  request={line.rescheduleRequest}
                  onChanged={() => refetch()}
                />

                <ItemReviewPanel
                  orderLineId={line.id}
                  orderId={order.id}
                  status={line.status}
                  settledAt={line.settledAt}
                  existingReview={line.review}
                  onChanged={() => refetch()}
                />

                {line.shipments.length > 0 && (
                  <div className="flex flex-col gap-2 border-t border-border pt-3">
                    <h3 className="text-xs font-medium text-muted-foreground">Pelacakan pengiriman</h3>
                    {line.shipments.map((shipment) => (
                      <div key={shipment.id} className="flex flex-col gap-1 text-xs">
                        <div className="flex items-center gap-2">
                          <Badge variant="outline">
                            {SHIPMENT_STATUS_LABEL[shipment.status] ?? shipment.status}
                          </Badge>
                          {shipment.providerReference && (
                            <span className="text-muted-foreground">Ref: {shipment.providerReference}</span>
                          )}
                        </div>
                        {shipment.history.length > 0 && (
                          <ol className="flex flex-col gap-0.5 pl-3 text-muted-foreground">
                            {shipment.history.map((entry, index) => (
                              <li key={index}>
                                {formatJakarta(new Date(entry.createdAt))} —{" "}
                                {SHIPMENT_STATUS_LABEL[entry.toStatus] ?? entry.toStatus}
                              </li>
                            ))}
                          </ol>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {line.statusHistory.length > 0 && (
                  <details className="text-xs text-muted-foreground">
                    <summary className="cursor-pointer select-none">Riwayat status</summary>
                    <ol className="mt-2 flex flex-col gap-0.5 pl-3">
                      {line.statusHistory.map((entry, index) => (
                        <li key={index}>
                          {formatJakarta(new Date(entry.createdAt))} —{" "}
                          {ORDER_STATUS_LABEL[entry.toStatus] ?? entry.toStatus}
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
