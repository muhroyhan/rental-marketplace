import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { loadOrderDetail } from "./data";
import { OrderDetailView } from "./order-detail-view";

export const metadata: Metadata = {
  title: "Detail Pesanan — RentHub",
  robots: { index: false, follow: false },
};

type Props = { params: Promise<{ orderId: string }> };

export default async function OrderDetailPage({ params }: Props) {
  const { orderId } = await params;
  const session = await requireSession();

  const order = await loadOrderDetail(orderId, session.user.id);
  if (!order) notFound();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Detail Pesanan</h1>
      <OrderDetailView initialOrder={order} />
    </div>
  );
}
