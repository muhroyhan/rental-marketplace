"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PriceBreakdownCard } from "@/components/renthub/price-breakdown-card";
import { formatRupiah } from "@/lib/money";
import { placeOrderAction } from "./actions";

export function CheckoutView({
  rentSubtotal,
  renterFee,
  deliveryFee,
  depositTotal,
  promoDiscount,
  grandTotal,
  spendableBalance,
}: {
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
      <div className="flex-1">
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
      </div>

      <aside className="flex w-full flex-col gap-4 lg:w-80">
        <div className="flex flex-col gap-2 rounded-xl border border-border p-4 text-sm">
          <h2 className="font-medium">Metode pembayaran</h2>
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

        <Button className="w-full" size="lg" disabled={pending} onClick={onPlaceOrder}>
          {pending ? "Memproses..." : "Buat pesanan"}
        </Button>
        <p className="text-xs text-muted-foreground">
          Anda punya 2 jam untuk menyelesaikan pembayaran sebelum pesanan dibatalkan otomatis.
        </p>
      </aside>
    </div>
  );
}
