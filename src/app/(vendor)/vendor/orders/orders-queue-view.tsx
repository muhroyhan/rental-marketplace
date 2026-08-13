"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { OrderStatusBadge } from "@/components/renthub/order-status-badge";
import { EmptyState } from "@/components/renthub/empty-state";
import { formatRupiah } from "@/lib/money";
import { formatJakarta } from "@/lib/time";
import { listVendorOrderLinesAction } from "./actions";
import type { VendorLineView } from "./types";

export function OrdersQueueView({ initialLines }: { initialLines: VendorLineView[] }) {
  const { data } = useQuery({
    queryKey: ["vendor-order-lines"],
    queryFn: async () => {
      const result = await listVendorOrderLinesAction();
      if (!result.ok) throw new Error(result.error.message);
      return result.value.lines.map(
        (line): VendorLineView => ({
          id: line.id,
          itemName: line.itemName,
          status: line.status,
          qty: line.qty,
          renterName: line.renterName,
          capturedTotal: line.capturedTotal.toString(),
          createdAt: line.createdAt.toISOString(),
        }),
      );
    },
    initialData: initialLines,
    // UI plan §13: 30s, never stops — the vendor queue is always "live".
    refetchInterval: 30_000,
  });

  const lines = data ?? initialLines;

  if (lines.length === 0) {
    return <EmptyState title="Belum ada pesanan masuk" />;
  }

  return (
    <div className="flex flex-col gap-3">
      {lines.map((line) => (
        <Link key={line.id} href={`/vendor/orders/${line.id}`}>
          <Card className="transition-colors hover:bg-muted">
            <CardContent className="flex items-center justify-between gap-4 py-3 text-sm">
              <div className="flex flex-col">
                <span className="font-medium">
                  {line.itemName} × {line.qty}
                </span>
                <span className="text-xs text-muted-foreground">
                  {line.renterName} · {formatJakarta(new Date(line.createdAt))}
                </span>
              </div>
              <div className="flex flex-col items-end gap-1">
                <OrderStatusBadge status={line.status} />
                <span className="text-xs font-medium">{formatRupiah(BigInt(line.capturedTotal))}</span>
              </div>
            </CardContent>
          </Card>
        </Link>
      ))}
    </div>
  );
}
