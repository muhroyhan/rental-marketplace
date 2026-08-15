import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { order } from "@/db/schema/order";
import { paymentIntent } from "@/db/schema/payment";
import { Button } from "@/components/ui/button";
import { PaymentStatusPanel } from "./payment-status";

export const metadata: Metadata = {
  title: "Pembayaran — RentHub",
  robots: { index: false, follow: false },
};

type Props = { params: Promise<{ orderId: string }> };

export default async function PaymentPage({ params }: Props) {
  const { orderId } = await params;
  const session = await requireSession();

  const [orderRow] = await db
    .select({ id: order.id })
    .from(order)
    .where(and(eq(order.id, orderId), eq(order.renterId, session.user.id)));
  if (!orderRow) notFound();

  // The live intent if there is one, otherwise the most recent — a retired intent still has
  // to render so the renter can see why (expired/cancelled) and hit "Bayar lagi".
  const [active] = await db
    .select()
    .from(paymentIntent)
    .where(
      and(
        eq(paymentIntent.orderId, orderId),
        inArray(paymentIntent.state, ["pending", "awaiting_gateway"]),
      ),
    )
    .limit(1);

  const intent =
    active ??
    (
      await db
        .select()
        .from(paymentIntent)
        .where(eq(paymentIntent.orderId, orderId))
        .orderBy(desc(paymentIntent.createdAt))
        .limit(1)
    )[0];

  if (!intent) notFound();

  return (
    <div className="flex flex-col gap-6">
      <h1 className="font-heading text-2xl font-semibold">Pembayaran</h1>
      <PaymentStatusPanel
        orderId={orderId}
        paymentIntentId={intent.id}
        initialState={intent.state}
        amount={intent.amount.toString()}
        expiresAt={intent.expiresAt.toISOString()}
      />
      <Button nativeButton={false} render={<Link href={`/orders/${orderId}`} />} variant="outline" className="w-fit">
        Lihat detail pesanan
      </Button>
    </div>
  );
}
