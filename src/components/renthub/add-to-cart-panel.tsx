"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Field, FieldLabel } from "@/components/ui/field";
import type { Period } from "@/modules/availability/period";
import { addToCartAction } from "@/app/(renter)/cart/actions";
import { AvailabilityDateRangePicker } from "./availability-date-range-picker";
import { STICKY_CTA_MOBILE } from "./page-shell";
import { GuideAnchor } from "@/components/guide/guide-anchor";

export type AddressOption = { id: string; label: string; fullAddress: string };

const COMBINE_REJECTION_LABEL: Record<string, string> = {
  different_store: "item berasal dari toko berbeda",
  different_destination: "alamat pengiriman berbeda",
  different_courier: "kurir berbeda",
  different_period: "periode sewa berbeda",
  exceeds_fleet_capacity: "total berat melebihi kapasitas kurir",
  unknown_fleet: "kurir tidak dikenal",
};

/**
 * The single client island on the item detail page: it owns the chosen `Period` (so it can
 * submit it) while `AvailabilityDateRangePicker` owns the live stock lookup for that period.
 *
 * The page stays a Server Component around this, so the item's name, description, price
 * tiers and JSON-LD are all in the initial HTML — this island only adds the interaction.
 */
export function AddToCartPanel({
  itemId,
  defaultPeriodStart,
  defaultPeriodEnd,
  isSignedIn,
  addresses,
}: {
  itemId: string;
  defaultPeriodStart: string;
  defaultPeriodEnd: string;
  isSignedIn: boolean;
  addresses: AddressOption[];
}) {
  const router = useRouter();
  const [period, setPeriod] = useState<Period>({
    start: new Date(defaultPeriodStart),
    end: new Date(defaultPeriodEnd),
  });
  const [availableQty, setAvailableQty] = useState<number | null>(null);
  const [availabilityPending, setAvailabilityPending] = useState(true);
  const [qty, setQty] = useState(1);
  const [addressId, setAddressId] = useState(addresses[0]?.id ?? "");
  const [pending, setPending] = useState(false);

  // Stable identity so the picker's effect does not re-fire on every parent render.
  const handleAvailability = useCallback((next: number | null, pending: boolean) => {
    setAvailableQty(next);
    setAvailabilityPending(pending);
  }, []);

  async function onAddToCart() {
    setPending(true);
    try {
      const result = await addToCartAction({
        itemId,
        qty,
        start: period.start.toISOString(),
        end: period.end.toISOString(),
        destinationAddressId: addressId,
      });

      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      if (result.value.combineNote) {
        toast.info(
          `Pengiriman tidak digabung: ${COMBINE_REJECTION_LABEL[result.value.combineNote] ?? result.value.combineNote}.`,
        );
      }
      toast.success("Ditambahkan ke keranjang.");
      router.push("/cart");
    } catch {
      toast.error("Gagal menghubungi server. Coba lagi.");
    } finally {
      setPending(false);
    }
  }

  const soldOut = availableQty !== null && availableQty <= 0;
  const overQty = availableQty !== null && qty > availableQty;
  const invalidPeriod = period.start.getTime() >= period.end.getTime();

  return (
    <div className="flex flex-col gap-3">
      <GuideAnchor id="availability.gist-exclusion">
        <AvailabilityDateRangePicker
          itemId={itemId}
          period={period}
          onPeriodChange={setPeriod}
          onAvailabilityChange={handleAvailability}
        />
      </GuideAnchor>

      {!isSignedIn ? (
        <div className={STICKY_CTA_MOBILE}>
          <Button nativeButton={false} render={<Link href="/sign-in" />} className="w-full" size="lg">
            Masuk untuk menyewa
          </Button>
        </div>
      ) : addresses.length === 0 ? (
        <div className="flex flex-col gap-2 rounded-xl border border-dashed border-border p-4 text-sm">
          <p className="text-muted-foreground">Tambahkan alamat pengiriman dulu sebelum menyewa.</p>
          <div className={STICKY_CTA_MOBILE}>
            <Button
              nativeButton={false}
              render={<Link href="/account/addresses" />}
              variant="outline"
              className="w-full md:w-fit"
            >
              Kelola alamat
            </Button>
          </div>
        </div>
      ) : (
        <>
          <GuideAnchor id="cart.toctou-gap">
            <Field>
              <FieldLabel htmlFor="qty">Jumlah unit</FieldLabel>
              <Input
                id="qty"
                type="number"
                min={1}
                value={qty}
                onChange={(event) => setQty(Math.max(1, Number(event.target.value) || 1))}
              />
            </Field>
          </GuideAnchor>

          <GuideAnchor id="cart.delivery-group-combining">
            <Field>
              <FieldLabel>Alamat pengiriman</FieldLabel>
              <RadioGroup value={addressId} onValueChange={(value) => setAddressId(String(value))}>
                {addresses.map((address) => (
                  <Label key={address.id} className="items-start rounded-lg border border-input px-3 py-2">
                    <RadioGroupItem value={address.id} className="mt-0.5" />
                    <span className="flex flex-col">
                      <span className="font-medium">{address.label}</span>
                      <span className="text-xs text-muted-foreground">{address.fullAddress}</span>
                    </span>
                  </Label>
                ))}
              </RadioGroup>
            </Field>
          </GuideAnchor>

          <GuideAnchor id="cart.advisory-lock">
            <div className={STICKY_CTA_MOBILE}>
              <Button
                className="w-full"
                size="lg"
                disabled={pending || availabilityPending || invalidPeriod || soldOut || overQty || addressId === ""}
                onClick={onAddToCart}
              >
                {pending
                  ? "Menambahkan..."
                  : soldOut
                    ? "Stok habis"
                    : overQty
                      ? `Maksimal ${availableQty} unit`
                      : "Tambah ke keranjang"}
              </Button>
            </div>
          </GuideAnchor>
        </>
      )}
    </div>
  );
}
