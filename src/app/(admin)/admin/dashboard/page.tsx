import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireRole } from "@/lib/session";
import { countOrderLinesByStatus, getGmvSummary } from "@/modules/order/queries";
import { countOpenDisputes } from "@/modules/dispute/service";
import { countPendingWithdrawals } from "@/modules/withdrawal/service";
import { Card, CardContent } from "@/components/ui/card";
import { ORDER_STATUS_LABEL } from "@/components/renthub/order-status-badge";
import { formatRupiah } from "@/lib/money";
import type { OrderLineStatus } from "@/modules/order/policy";

export const metadata: Metadata = {
  title: "Dashboard — Admin RentHub",
  robots: { index: false, follow: false },
};

/** Display order for the active-order breakdown — roughly earliest to latest in the order lifecycle. */
const STATUS_DISPLAY_ORDER: OrderLineStatus[] = [
  "awaitingPayment",
  "pendingVerification",
  "awaitingConfirmation",
  "awaitingReschedulePayment",
  "waitingForDelivery",
  "waitingForPickup",
  "outForDelivery",
  "renting",
  "returned",
  "disputed",
];

export default async function AdminDashboardPage() {
  await requireRole("admin");

  const [statusCounts, openDisputes, pendingWithdrawals, gmv] = await Promise.all([
    countOrderLinesByStatus(db),
    countOpenDisputes(db),
    countPendingWithdrawals(db),
    getGmvSummary(db),
  ]);

  const totalActive = STATUS_DISPLAY_ORDER.reduce((sum, status) => sum + (statusCounts[status] ?? 0), 0);

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h1 className="text-2xl font-semibold">Dashboard</h1>
        <p className="text-sm text-muted-foreground">Ringkasan angka kasar — bukan laporan finansial.</p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">Order aktif</span>
            <span className="text-2xl font-semibold">{totalActive}</span>
          </CardContent>
        </Card>
        <Link href="/admin/disputes?state=open">
          <Card className="transition-colors hover:bg-muted">
            <CardContent className="flex flex-col gap-1 py-4">
              <span className="text-sm text-muted-foreground">Dispute terbuka</span>
              <span className="text-2xl font-semibold">{openDisputes}</span>
            </CardContent>
          </Card>
        </Link>
        <Link href="/admin/withdrawals?state=pending">
          <Card className="transition-colors hover:bg-muted">
            <CardContent className="flex flex-col gap-1 py-4">
              <span className="text-sm text-muted-foreground">Withdrawal menunggu</span>
              <span className="text-2xl font-semibold">{pendingWithdrawals}</span>
            </CardContent>
          </Card>
        </Link>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">GMV kasar (30 hari)</span>
            <span className="text-xl font-semibold">{formatRupiah(gmv.last30Days)}</span>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex flex-col gap-1 py-4">
            <span className="text-sm text-muted-foreground">GMV kasar (sepanjang waktu)</span>
            <span className="text-xl font-semibold">{formatRupiah(gmv.allTime)}</span>
            <span className="text-xs text-muted-foreground">{gmv.orderCount} order tercatat</span>
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Order per status</h2>
          <Link href="/admin/orders" className="text-sm text-primary hover:underline">
            Lihat semua order
          </Link>
        </div>
        <div className="flex flex-col gap-2">
          {STATUS_DISPLAY_ORDER.filter((status) => (statusCounts[status] ?? 0) > 0).map((status) => (
            <Link key={status} href={`/admin/orders?status=${status}`}>
              <Card className="transition-colors hover:bg-muted">
                <CardContent className="flex items-center justify-between py-3 text-sm">
                  <span>{ORDER_STATUS_LABEL[status]}</span>
                  <span className="font-medium">{statusCounts[status]}</span>
                </CardContent>
              </Card>
            </Link>
          ))}
          {totalActive === 0 && <p className="text-sm text-muted-foreground">Tidak ada order aktif saat ini.</p>}
        </div>
      </div>
    </div>
  );
}
