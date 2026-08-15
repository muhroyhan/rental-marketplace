import type { Metadata } from "next";
import Link from "next/link";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { EmptyState } from "@/components/renthub/empty-state";
import { Button } from "@/components/ui/button";
import { listCartLines } from "@/modules/cart/service";
import { getActiveCartForUser, listCartLineDisplays, listDeliveryGroups } from "@/modules/cart/queries";
import { getPromoCodeById } from "@/modules/promo/queries";
import { computeLinePricing } from "@/modules/pricing/policy";
import { STICKY_CTA_CLEARANCE_MOBILE } from "@/components/renthub/page-shell";
import { cn } from "@/lib/utils";
import { CartView, type CartViewLine } from "./cart-view";

export const metadata: Metadata = {
  title: "Keranjang — RentHub",
  robots: { index: false, follow: false },
};

export default async function CartPage() {
  const session = await requireSession();
  const cartRow = await getActiveCartForUser(db, session.user.id);

  if (!cartRow) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="font-heading text-2xl font-semibold">Keranjang</h1>
        <EmptyState title="Keranjang kosong" description="Belum ada item yang Anda tambahkan." />
        <Button nativeButton={false} render={<Link href="/" />} className="w-fit">
          Mulai cari barang
        </Button>
      </div>
    );
  }

  const [priced, displays, deliveryGroups] = await Promise.all([
    listCartLines(db, cartRow.id),
    listCartLineDisplays(db, cartRow.id),
    listDeliveryGroups(db, cartRow.id),
  ]);

  if (priced.length === 0) {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="font-heading text-2xl font-semibold">Keranjang</h1>
        <EmptyState title="Keranjang kosong" description="Belum ada item yang Anda tambahkan." />
        <Button nativeButton={false} render={<Link href="/" />} className="w-fit">
          Mulai cari barang
        </Button>
      </div>
    );
  }

  const displayById = new Map(displays.map((row) => [row.id, row]));

  // `computeLinePricing` is the same pure function the order snapshot freezes at checkout,
  // so what the renter sees here cannot drift from what the ledger records.
  const pricingByLine = priced.map((line) => ({
    line,
    pricing: computeLinePricing({
      tiers: line.tiers,
      period: line.period,
      qty: line.qty,
      deposit: line.deposit,
      operatorIncluded: line.operatorIncluded,
      deliveryFee: line.deliveryFeeShare,
    }),
  }));

  const lines: CartViewLine[] = pricingByLine.map(({ line, pricing }) => {
    const display = displayById.get(line.id);
    return {
      id: line.id,
      itemName: display?.itemName ?? "Item",
      itemSlug: display?.itemSlug ?? "",
      imageUrl: display?.imageUrl ?? null,
      storeName: display?.storeName ?? "",
      storeSlug: display?.storeSlug ?? "",
      qty: line.qty,
      deliveryGroupId: display?.deliveryGroupId ?? null,
      periodStart: line.period.start.toISOString(),
      periodEnd: line.period.end.toISOString(),
      // bigint is not serializable across the server/client boundary — pass decimal strings
      // and rebuild them client-side, never a lossy Number.
      rentSubtotal: pricing.rentSubtotal.toString(),
      deliveryFeeShare: pricing.deliveryFee.toString(),
      depositTotal: pricing.depositTotal.toString(),
      renterFee: pricing.renterFee.toString(),
      lineTotal: pricing.renterTotal.toString(),
    };
  });

  const sum = (pick: (p: (typeof pricingByLine)[number]["pricing"]) => bigint): bigint =>
    pricingByLine.reduce((acc, entry) => acc + pick(entry.pricing), 0n);

  const rentSubtotal = sum((p) => p.rentSubtotal);
  const renterFee = sum((p) => p.renterFee);
  const deliveryFee = sum((p) => p.deliveryFee);
  const depositTotal = sum((p) => p.depositTotal);

  // The discount only counts while the snapshot is still valid; `promoInvalidReason` being
  // set means the cart changed underneath it and the renter has to be told, not silently
  // charged the discounted total.
  const promoDiscount =
    cartRow.promoInvalidReason === null ? (cartRow.promoDiscountSnapshot ?? 0n) : 0n;
  const grandTotal = rentSubtotal + renterFee + deliveryFee + depositTotal - promoDiscount;

  const appliedPromo = cartRow.promoCodeId ? await getPromoCodeById(db, cartRow.promoCodeId) : null;

  return (
    <div className={cn("flex flex-col gap-6", STICKY_CTA_CLEARANCE_MOBILE)}>
      <h1 className="font-heading text-2xl font-semibold">Keranjang</h1>
      <CartView
        lines={lines}
        totals={{
          rentSubtotal: rentSubtotal.toString(),
          renterFee: renterFee.toString(),
          deliveryFee: deliveryFee.toString(),
          depositTotal: depositTotal.toString(),
          promoDiscount: promoDiscount.toString(),
          grandTotal: grandTotal.toString(),
        }}
        appliedPromoCode={appliedPromo?.code ?? null}
        promoInvalidReason={cartRow.promoInvalidReason}
        deliveryGroups={deliveryGroups.map((group) => ({
          ...group,
          deliveryFee: group.deliveryFee.toString(),
        }))}
      />
    </div>
  );
}
