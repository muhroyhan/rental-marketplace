import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { loadVendorLineDetail } from "./data";
import { OrderLineView } from "./order-line-view";

export const metadata: Metadata = {
  title: "Detail Pesanan — RentHub",
  robots: { index: false, follow: false },
};

export default async function VendorOrderLineDetailPage({
  params,
}: {
  params: Promise<{ orderLineId: string }>;
}) {
  const { orderLineId } = await params;
  const session = await requireSession();
  const line = await loadVendorLineDetail(orderLineId, session.user.id);
  if (!line) notFound();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">Detail Pesanan</h1>
      <OrderLineView initial={line} />
    </div>
  );
}
