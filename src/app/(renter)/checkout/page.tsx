import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db } from "@/db/client";
import { requireSession } from "@/lib/session";
import { listCartLines, revalidateCartPromo } from "@/modules/cart/service";
import { getActiveCartForUser, listCartLineDisplays, listDeliveryGroups } from "@/modules/cart/queries";
import { computeLinePricing } from "@/modules/pricing/policy";
import { findFleet } from "@/modules/delivery/policy";
import { renterSpendableBalance } from "@/modules/ledger/service";
import { blockingDebt } from "@/modules/withdrawal/service";
import { formatRupiah } from "@/lib/money";
import { STICKY_CTA_CLEARANCE_MOBILE } from "@/components/renthub/page-shell";
import { cn } from "@/lib/utils";
import { CheckoutView, type CheckoutAddress, type CheckoutDeliveryGroup, type CheckoutViewLine } from "./checkout-view";

export const metadata: Metadata = {
  title: "Checkout — RentHub",
  robots: { index: false, follow: false },
};

export default async function CheckoutPage() {
  const session = await requireSession();
  const initialCart = await getActiveCartForUser(db, session.user.id);
  if (!initialCart) redirect("/cart");

  // `addCartLine`/`removeCartLine`/`updateCartLineQty` already revalidate, so the snapshot
  // is fresh with respect to the CART. It is not fresh with respect to the PROMO: expiry,
  // start date, a quota another renter exhausted, and the per-user limit all invalidate a
  // code without anyone touching this cart, so no mutation fires and the stale discount
  // survives to this page.
  //
  // That gap is what made the "promo tidak lagi berlaku" banner below unreachable in
  // practice: the renter saw a discounted total here, pressed the button, and
  // `doReservePromoUsage` — which re-evaluates inside checkout's transaction — threw
  // `ConflictError` instead. Revalidating on the last screen before the money moves turns
  // that ambush back into the warning the banner was written to be.
  //
  // Safe to run during render: it recomputes from current state and overwrites, so a
  // re-render repeats the work rather than compounding it.
  await revalidateCartPromo(db, initialCart.id);
  const cartRow = await getActiveCartForUser(db, session.user.id);
  if (!cartRow) redirect("/cart");

  const priced = await listCartLines(db, cartRow.id);
  if (priced.length === 0) redirect("/cart");

  // Read-only recap data — the same two queries `cart/page.tsx` already uses for display.
  // Nothing here re-derives pricing or delivery grouping; it only presents what `priced` and
  // `revalidateCartPromo` above already computed.
  const [displays, deliveryGroupRows] = await Promise.all([
    listCartLineDisplays(db, cartRow.id),
    listDeliveryGroups(db, cartRow.id),
  ]);
  const displayById = new Map(displays.map((row) => [row.id, row]));

  const recapLines: CheckoutViewLine[] = priced.map((line) => {
    const display = displayById.get(line.id);
    return {
      id: line.id,
      itemName: display?.itemName ?? "Item",
      itemSlug: display?.itemSlug ?? "",
      imageUrl: display?.imageUrl ?? null,
      storeName: display?.storeName ?? "",
      storeSlug: display?.storeSlug ?? "",
      qty: line.qty,
      periodStart: line.period.start.toISOString(),
      periodEnd: line.period.end.toISOString(),
    };
  });

  const recapDeliveryGroups: CheckoutDeliveryGroup[] = deliveryGroupRows.map((group) => ({
    id: group.id,
    // `findFleet` is a pure lookup against the local fleet table (`modules/delivery/policy`),
    // read here only for its human-readable name — never used to recompute a fee.
    fleetName: findFleet(group.fleetId)?.name ?? group.fleetId,
    deliveryFee: group.deliveryFee.toString(),
    addressLabel: group.addressLabel,
    addressFull: group.addressFull,
  }));

  const recapAddresses: CheckoutAddress[] = [
    ...new Map(recapDeliveryGroups.map((group) => [group.addressFull, { label: group.addressLabel, full: group.addressFull }])).values(),
  ];

  const pricings = priced.map((line) =>
    computeLinePricing({
      tiers: line.tiers,
      period: line.period,
      qty: line.qty,
      deposit: line.deposit,
      operatorIncluded: line.operatorIncluded,
      deliveryFee: line.deliveryFeeShare,
    }),
  );

  const sum = (pick: (p: (typeof pricings)[number]) => bigint): bigint =>
    pricings.reduce((acc, pricing) => acc + pick(pricing), 0n);

  const rentSubtotal = sum((p) => p.rentSubtotal);
  const renterFee = sum((p) => p.renterFee);
  const deliveryFee = sum((p) => p.deliveryFee);
  const depositTotal = sum((p) => p.depositTotal);
  const promoDiscount =
    cartRow.promoInvalidReason === null ? (cartRow.promoDiscountSnapshot ?? 0n) : 0n;
  const grandTotal = rentSubtotal + renterFee + deliveryFee + depositTotal - promoDiscount;

  const spendableBalance = await renterSpendableBalance(db, session.user.id);
  // Audit U1.4 — the whole point of showing this HERE: `checkout` bills
  // `capturedTotal + debtAmount` inside its own transaction, and the price breakdown below
  // this banner is computed from the cart alone. Without this, the renter's first sight of
  // the debt is a payment intent larger than the total they were just shown.
  const debt = await blockingDebt(db, session.user.id);

  return (
    <div className={cn("flex flex-col gap-6", STICKY_CTA_CLEARANCE_MOBILE)}>
      <h1 className="font-heading text-2xl font-semibold">Checkout</h1>
      {debt !== null && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Anda punya tagihan tertunggak {formatRupiah(debt)} yang akan ditambahkan ke
          total di bawah bila saldo Anda belum cukup untuk melunasinya.{" "}
          <Link href="/account/balance" className="underline underline-offset-4">
            Lihat rincian
          </Link>
          .
        </p>
      )}
      {cartRow.promoInvalidReason && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          Promo tidak lagi berlaku untuk keranjang ini ({cartRow.promoInvalidReason}) — total di
          bawah sudah tanpa diskon.
        </p>
      )}
      <CheckoutView
        addresses={recapAddresses}
        lines={recapLines}
        deliveryGroups={recapDeliveryGroups}
        rentSubtotal={rentSubtotal.toString()}
        renterFee={renterFee.toString()}
        deliveryFee={deliveryFee.toString()}
        depositTotal={depositTotal.toString()}
        promoDiscount={promoDiscount.toString()}
        grandTotal={grandTotal.toString()}
        spendableBalance={spendableBalance.toString()}
      />
    </div>
  );
}
