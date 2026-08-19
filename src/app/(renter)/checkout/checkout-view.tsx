"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PriceBreakdownCard } from "@/components/renthub/price-breakdown-card";
import { STICKY_CTA_MOBILE } from "@/components/renthub/page-shell";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import { formatRupiah } from "@/lib/money";
import { cn } from "@/lib/utils";
import { formatJakarta } from "@/lib/time";
import { placeOrderAction } from "./actions";

export type CheckoutViewLine = {
  id: string;
  itemName: string;
  itemSlug: string;
  imageUrl: string | null;
  storeName: string;
  storeSlug: string;
  qty: number;
  periodStart: string;
  periodEnd: string;
};

export type CheckoutDeliveryGroup = {
  id: string;
  fleetName: string;
  deliveryFee: string;
  addressLabel: string;
  addressFull: string;
};

export type CheckoutAddress = {
  label: string;
  full: string;
};

export function CheckoutView({
  addresses,
  lines,
  deliveryGroups,
  rentSubtotal,
  renterFee,
  deliveryFee,
  depositTotal,
  promoDiscount,
  grandTotal,
  spendableBalance,
}: {
  addresses: CheckoutAddress[];
  lines: CheckoutViewLine[];
  deliveryGroups: CheckoutDeliveryGroup[];
  rentSubtotal: string;
  renterFee: string;
  deliveryFee: string;
  depositTotal: string;
  promoDiscount: string;
  grandTotal: string;
  spendableBalance: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  const total = BigInt(grandTotal);
  const balance = BigInt(spendableBalance);
  // Mirrors `order/policy.planFunding`: balance is spent first, the remainder goes to the
  // gateway. Shown here as a preview only — the authoritative split is computed server-side.
  const balancePortion = balance > 0n ? (balance > total ? total : balance) : 0n;
  const gatewayPortion = total - balancePortion;

  async function onPlaceOrder() {
    setPending(true);
    try {
      const result = await placeOrderAction();
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      router.push(`/checkout/${result.value.orderId}/payment`);
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <div className="flex flex-1 flex-col gap-4">
        <section className="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">Alamat pengiriman</h2>
            <Link href="/cart" className="text-xs text-muted-foreground hover:underline">
              Ubah
            </Link>
          </div>
          {addresses.length === 0 ? (
            <p className="text-muted-foreground">Tidak ada alamat pengiriman untuk pesanan ini.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {addresses.map((address) => (
                <div key={address.full}>
                  <p className="font-medium">{address.label}</p>
                  <p className="text-muted-foreground">{address.full}</p>
                </div>
              ))}
            </div>
          )}
        </section>

        <GuideAnchor id="checkout.pricing-freeze">
          <section className="flex flex-col gap-3 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
            <h2 className="font-medium">Item yang disewa</h2>
            <div className="flex flex-col gap-3">
              {lines.map((line) => (
                <div key={line.id} className="flex gap-3">
                  <div className="relative size-14 shrink-0 overflow-hidden rounded-lg bg-muted">
                    {line.imageUrl && (
                      <Image src={line.imageUrl} alt={line.itemName} fill sizes="56px" className="object-cover" />
                    )}
                  </div>
                  <div className="flex flex-1 flex-col">
                    <span className="font-medium">{line.itemName}</span>
                    <span className="text-xs text-muted-foreground">
                      {line.storeName} · {line.qty}x
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {formatJakarta(new Date(line.periodStart))} → {formatJakarta(new Date(line.periodEnd))}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </GuideAnchor>

        <GuideAnchor id="money.largest-remainder">
          <section className="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
            <h2 className="font-medium">Pengiriman</h2>
            {deliveryGroups.length === 0 ? (
              <p className="text-muted-foreground">Tidak ada pengiriman untuk pesanan ini.</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {deliveryGroups.map((group) => (
                  <div key={group.id} className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">
                      {group.fleetName} · Ke {group.addressLabel}
                    </span>
                    <span className="font-medium">{formatRupiah(BigInt(group.deliveryFee))}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </GuideAnchor>

        <GuideAnchor id="checkout.promo-row-lock">
          <PriceBreakdownCard
            rows={[
              { label: "Subtotal sewa", amount: BigInt(rentSubtotal) },
              { label: "Biaya layanan (5%)", amount: BigInt(renterFee) },
              { label: "Ongkos kirim", amount: BigInt(deliveryFee) },
              { label: "Deposit (dikembalikan)", amount: BigInt(depositTotal), muted: true },
              ...(BigInt(promoDiscount) > 0n
                ? [{ label: "Diskon promo", amount: -BigInt(promoDiscount) }]
                : []),
            ]}
            total={total}
            totalLabel="Total bayar"
          />
        </GuideAnchor>
      </div>

      <aside className="flex w-full flex-col gap-4 lg:w-80">
        <GuideAnchor id="checkout.idempotency">
          <div className="flex flex-col gap-2 rounded-xl bg-card p-4 text-sm ring-1 ring-foreground/10">
            <h2 className="font-medium">Pembayaran</h2>
            {balancePortion > 0n && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Saldo Platform</span>
                <span>{formatRupiah(balancePortion)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-muted-foreground">Gateway pembayaran</span>
              <span>{formatRupiah(gatewayPortion)}</span>
            </div>
            {balancePortion > 0n && gatewayPortion > 0n && (
              <p className="text-xs text-muted-foreground">
                Saldo dipakai lebih dulu, sisanya dibayar lewat gateway.
              </p>
            )}
          </div>
        </GuideAnchor>

        {/* Design audit (Phase 6.5 finding #7) — same fix as cart-view: total shown next to
            the button in the mobile sticky bar, hidden on desktop where it's already visible
            in the price breakdown card. */}
        <GuideAnchor id="checkout.serializable-lock-order">
          <div className={cn(STICKY_CTA_MOBILE, "flex items-center justify-between gap-3")}>
            <div className="flex flex-col md:hidden">
              <span className="text-xs text-muted-foreground">Total bayar</span>
              <span className="text-base font-semibold">{formatRupiah(total)}</span>
            </div>
            <Button className="flex-1 md:w-full" size="lg" disabled={pending} onClick={onPlaceOrder}>
              {pending ? "Memproses..." : "Buat pesanan"}
            </Button>
          </div>
        </GuideAnchor>
        <p className="text-xs text-muted-foreground">
          Anda punya 2 jam untuk menyelesaikan pembayaran sebelum pesanan dibatalkan otomatis.
        </p>
      </aside>
    </div>
  );
}
