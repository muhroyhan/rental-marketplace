import { Badge } from "@/components/ui/badge";
import { formatRupiah } from "@/lib/money";
import type { PromoCodeRow } from "@/modules/promo/queries";

/** Formats real promo fields into copy — `promoCode` has no marketing-text column, so the
 * wording is generated from `type`/`value`/`minTransaction`, never invented. */
function describePromo(promo: PromoCodeRow): string {
  const discount = promo.type === "percent" ? `${promo.value}%` : formatRupiah(promo.value);
  const minTransaction = promo.minTransaction > 0n ? ` · min. belanja ${formatRupiah(promo.minTransaction)}` : "";
  return `Diskon ${discount} untuk semua item${minTransaction}`;
}

/** Design audit (Phase 6.5 finding #9) — home page had no promo banner at all. Platform-wide
 * (`scope: "all"`) promos only, resolved by `listActivePlatformPromos`. */
export function PromoBanner({ promo }: { promo: PromoCodeRow }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-primary/10 p-5 ring-1 ring-primary/20">
      <p className="text-sm font-medium text-primary md:text-base">{describePromo(promo)}</p>
      <div className="flex items-center gap-2 text-sm">
        <span className="text-muted-foreground">Pakai kode</span>
        <Badge variant="secondary">{promo.code}</Badge>
      </div>
    </div>
  );
}
