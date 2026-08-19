"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { PriceBreakdownCard } from "@/components/renthub/price-breakdown-card";
import { STICKY_CTA_MOBILE } from "@/components/renthub/page-shell";
import { GuideAnchor } from "@/components/guide/guide-anchor";
import { formatRupiah } from "@/lib/money";
import { cn } from "@/lib/utils";
import { formatJakarta } from "@/lib/time";
import {
  updateQtyAction,
  removeLineAction,
  removeStoreLinesAction,
  applyPromoAction,
  removePromoAction,
} from "./actions";

const PROMO_REJECTION_LABEL: Record<string, string> = {
  not_active: "Kode promo tidak aktif.",
  not_started: "Kode promo belum berlaku.",
  expired: "Kode promo sudah kedaluwarsa.",
  below_min_transaction: "Nilai transaksi belum memenuhi minimum promo.",
  no_eligible_lines: "Tidak ada item di keranjang yang memenuhi syarat promo ini.",
  quota_exhausted: "Kuota promo sudah habis.",
  per_user_limit_reached: "Anda sudah mencapai batas pemakaian promo ini.",
};

export type CartViewLine = {
  id: string;
  itemName: string;
  itemSlug: string;
  imageUrl: string | null;
  storeName: string;
  storeSlug: string;
  qty: number;
  deliveryGroupId: string | null;
  periodStart: string;
  periodEnd: string;
  rentSubtotal: string;
  deliveryFeeShare: string;
  depositTotal: string;
  renterFee: string;
  lineTotal: string;
};

export type CartViewTotals = {
  rentSubtotal: string;
  renterFee: string;
  deliveryFee: string;
  depositTotal: string;
  promoDiscount: string;
  grandTotal: string;
};

export type DeliveryGroupView = {
  id: string;
  fleetId: string;
  deliveryFee: string;
  addressLabel: string;
  addressFull: string;
};

type StoreGroup = {
  storeSlug: string;
  storeName: string;
  lines: CartViewLine[];
};

/**
 * Phase 9b-1 — presentational grouping only, no new data: `deliveryGroup.storeId` is a real
 * column (schema/cart.ts), so one delivery group can never span two stores, which means every
 * "Pengiriman gabungan" banner below stays fully nested inside the store group it belongs to.
 */
function groupLinesByStore(lines: CartViewLine[]): StoreGroup[] {
  const groups = new Map<string, StoreGroup>();
  for (const line of lines) {
    const existing = groups.get(line.storeSlug);
    if (existing) {
      existing.lines.push(line);
    } else {
      groups.set(line.storeSlug, { storeSlug: line.storeSlug, storeName: line.storeName, lines: [line] });
    }
  }
  return [...groups.values()];
}

export function CartView({
  lines,
  totals,
  appliedPromoCode,
  promoInvalidReason,
  deliveryGroups,
}: {
  lines: CartViewLine[];
  totals: CartViewTotals;
  appliedPromoCode: string | null;
  promoInvalidReason: string | null;
  deliveryGroups: DeliveryGroupView[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [promoInput, setPromoInput] = useState("");

  async function run(work: () => Promise<{ ok: boolean; error?: { message: string } }>) {
    setPending(true);
    try {
      const result = await work();
      if (!result.ok) {
        toast.error(result.error?.message ?? "Terjadi kesalahan");
        return false;
      }
      router.refresh();
      return true;
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
      return false;
    } finally {
      setPending(false);
    }
  }

  async function onApplyPromo() {
    setPending(true);
    try {
      const result = await applyPromoAction(promoInput);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      if (!result.value.ok) {
        // A rejected promo is a legitimate outcome — show the reason, do not pretend success.
        toast.error(PROMO_REJECTION_LABEL[result.value.reason] ?? result.value.reason);
        return;
      }
      toast.success(`Promo diterapkan: −${formatRupiah(result.value.discount)}`);
      setPromoInput("");
      router.refresh();
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  const storeGroups = groupLinesByStore(lines);

  return (
    <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
      <div className="flex flex-1 flex-col gap-4">
        {storeGroups.map((storeGroup) => {
          const groupSubtotal = storeGroup.lines.reduce((sum, line) => sum + BigInt(line.lineTotal), 0n);
          const deliveryGroupsInStore = deliveryGroups.filter((group) =>
            storeGroup.lines.some((line) => line.deliveryGroupId === group.id),
          );

          return (
            <div
              key={storeGroup.storeSlug}
              className="flex flex-col gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm">
                  <Link href={`/stores/${storeGroup.storeSlug}`} className="font-medium hover:underline">
                    {storeGroup.storeName}
                  </Link>
                  <span className="text-muted-foreground">· {storeGroup.lines.length} item</span>
                </div>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={pending}
                  onClick={() => run(() => removeStoreLinesAction(storeGroup.lines.map((line) => line.id)))}
                >
                  Hapus semua
                </Button>
              </div>

              {deliveryGroupsInStore.map((group) => {
                const groupedLines = storeGroup.lines.filter((line) => line.deliveryGroupId === group.id);
                return groupedLines.length > 1 ? (
                  <GuideAnchor key={group.id} id="cart.delivery-fee-splitting">
                    <div className="rounded-xl border border-dashed border-border p-3 text-sm">
                      <p className="font-medium">Pengiriman gabungan ({groupedLines.length} item)</p>
                      <p className="text-muted-foreground">
                        Ke {group.addressLabel} · Ongkir {formatRupiah(BigInt(group.deliveryFee))}
                      </p>
                    </div>
                  </GuideAnchor>
                ) : null;
              })}

              <div className="flex flex-col gap-3">
                {storeGroup.lines.map((line) => (
                  <Card key={line.id}>
                    <CardContent className="flex gap-4 py-4">
                      <div className="relative size-20 shrink-0 overflow-hidden rounded-lg bg-muted">
                        {line.imageUrl && (
                          <Image src={line.imageUrl} alt={line.itemName} fill sizes="80px" className="object-cover" />
                        )}
                      </div>
                      <div className="flex flex-1 flex-col gap-1 text-sm">
                        <Link href={`/items/${line.itemSlug}`} className="font-medium hover:underline">
                          {line.itemName}
                        </Link>
                        {/* Store name demoted to plain text — the link now lives once, in this
                            group's header above, so a second link with the same accessible name
                            here would make `getByRole("link", { name: storeName })` ambiguous. */}
                        <span className="text-xs text-muted-foreground">{line.storeName}</span>
                        <p className="text-xs text-muted-foreground">
                          {formatJakarta(new Date(line.periodStart))} → {formatJakarta(new Date(line.periodEnd))}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          {line.deliveryGroupId && (
                            <Badge variant="secondary">{lines.filter((other) => other.deliveryGroupId === line.deliveryGroupId).length > 1 ? "Pengiriman gabungan" : "Pengiriman"}</Badge>
                          )}
                          <Badge variant="outline">Sewa {formatRupiah(BigInt(line.rentSubtotal))}</Badge>
                          {BigInt(line.deliveryFeeShare) > 0n && (
                            <Badge variant="outline">Ongkir {formatRupiah(BigInt(line.deliveryFeeShare))}</Badge>
                          )}
                          {BigInt(line.depositTotal) > 0n && (
                            <Badge variant="outline">Deposit {formatRupiah(BigInt(line.depositTotal))}</Badge>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-col items-end justify-between gap-2">
                        <span className="text-sm font-semibold">{formatRupiah(BigInt(line.lineTotal))}</span>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="outline"
                            size="icon-xs"
                            aria-label="Kurangi jumlah"
                            disabled={pending || line.qty <= 1}
                            onClick={() => run(() => updateQtyAction(line.id, line.qty - 1))}
                          >
                            −
                          </Button>
                          <span className="w-6 text-center text-sm">{line.qty}</span>
                          <Button
                            variant="outline"
                            size="icon-xs"
                            aria-label="Tambah jumlah"
                            disabled={pending}
                            onClick={() => run(() => updateQtyAction(line.id, line.qty + 1))}
                          >
                            +
                          </Button>
                        </div>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={pending}
                          onClick={() => run(() => removeLineAction(line.id))}
                        >
                          Hapus
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>

              <div className="flex items-center justify-between border-t border-border/60 pt-2 text-sm">
                <span className="text-muted-foreground">Subtotal {storeGroup.storeName}</span>
                <span className="font-medium">{formatRupiah(groupSubtotal)}</span>
              </div>
            </div>
          );
        })}
      </div>

      <aside className="flex w-full flex-col gap-4 lg:w-80">
        <GuideAnchor id="pricing.line-computation">
          <PriceBreakdownCard
            rows={[
              { label: "Subtotal sewa", amount: BigInt(totals.rentSubtotal) },
              { label: "Biaya layanan (5%)", amount: BigInt(totals.renterFee) },
              { label: "Ongkos kirim", amount: BigInt(totals.deliveryFee) },
              { label: "Deposit (dikembalikan)", amount: BigInt(totals.depositTotal), muted: true },
              ...(BigInt(totals.promoDiscount) > 0n
                ? [{ label: "Diskon promo", amount: -BigInt(totals.promoDiscount) }]
                : []),
            ]}
            total={BigInt(totals.grandTotal)}
            totalLabel="Total bayar"
          />
        </GuideAnchor>

        <GuideAnchor id="cart.promo-snapshot">
          <div className="flex flex-col gap-2 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
            <h2 className="text-sm font-medium">Kode promo</h2>
            {appliedPromoCode ? (
              <div className="flex items-center justify-between gap-2 text-sm">
                <Badge variant="secondary">{appliedPromoCode}</Badge>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={pending}
                  onClick={() => run(() => removePromoAction())}
                >
                  Lepas
                </Button>
              </div>
            ) : (
              <div className="flex gap-2">
                <Input
                  value={promoInput}
                  onChange={(event) => setPromoInput(event.target.value)}
                  placeholder="MASUKKANKODE"
                  aria-label="Kode promo"
                />
                <Button disabled={pending || promoInput.trim() === ""} onClick={onApplyPromo}>
                  Pakai
                </Button>
              </div>
            )}
            {promoInvalidReason && (
              <p className="text-sm text-destructive">
                {PROMO_REJECTION_LABEL[promoInvalidReason] ?? promoInvalidReason}
              </p>
            )}
          </div>
        </GuideAnchor>

        {/* Design audit (Phase 6.5 finding #7) — the mobile sticky bar previously showed only
            the button; the total lived in the price breakdown card above, out of view once
            the bar takes over. Shown here md:hidden since desktop already has it in view. */}
        <div className={cn(STICKY_CTA_MOBILE, "flex items-center justify-between gap-3")}>
          <div className="flex flex-col md:hidden">
            <span className="text-xs text-muted-foreground">Total bayar</span>
            <span className="text-base font-semibold">{formatRupiah(BigInt(totals.grandTotal))}</span>
          </div>
          <Button
            nativeButton={false}
            render={<Link href="/checkout" />}
            className="flex-1 md:w-full"
            size="lg"
          >
            Lanjut ke checkout
          </Button>
        </div>
      </aside>
    </div>
  );
}
