import type { Metadata } from "next";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listOrderLinesForVendor } from "@/modules/order/queries";
import { OrdersQueueView } from "./orders-queue-view";
import type { VendorLineView } from "./types";

export const metadata: Metadata = {
  title: "Pesanan Masuk — RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorOrdersPage() {
  const session = await requireSession();
  const { lines } = await listOrderLinesForVendor(db, { vendorUserId: session.user.id, limit: 50 });

  const initialLines: VendorLineView[] = lines.map((line) => ({
    id: line.id,
    itemName: line.itemName,
    status: line.status,
    qty: line.qty,
    renterName: line.renterName,
    capturedTotal: line.capturedTotal.toString(),
    createdAt: line.createdAt.toISOString(),
  }));

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Pesanan Masuk</h1>
      <OrdersQueueView initialLines={initialLines} />
    </div>
  );
}
