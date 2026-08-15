import Link from "next/link";
import Image from "next/image";
import { Badge } from "@/components/ui/badge";
import { formatRupiah } from "@/lib/money";
import type { ItemSummary } from "@/modules/catalog/queries";

export function ItemGrid({ items }: { items: ItemSummary[] }) {
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
      {items.map((item) => (
        <Link
          key={item.id}
          href={`/items/${item.slug}`}
          className="group flex flex-col gap-2 rounded-xl bg-card p-2 ring-1 ring-foreground/10 transition-all hover:-translate-y-0.5 hover:ring-primary/30 hover:shadow-md"
        >
          <div className="relative aspect-square overflow-hidden rounded-lg bg-muted">
            {item.imageUrl && (
              <Image
                src={item.imageUrl}
                alt={item.name}
                fill
                sizes="(min-width: 1024px) 25vw, 50vw"
                className="object-cover transition-transform duration-300 group-hover:scale-105"
              />
            )}
          </div>
          <div className="flex flex-col gap-1 px-1 pb-1">
            <span className="line-clamp-2 text-sm font-medium">{item.name}</span>
            {/* Design audit (Phase 6.5 finding #3) — the card had no store identity at all
                beyond the item photo; the store badge is the fastest trust signal a shopper
                scans a grid for. */}
            <Badge variant="outline" className="w-fit max-w-full">
              <span className="truncate">{item.storeName}</span>
            </Badge>
            <div className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
              <span>{item.city}</span>
              {/*
                Audit U1.5 — `getStoreRating` existed since Fase 10 with zero discovery
                call-sites. Only rendered when a caller actually fetched it (now all four
                catalog surfaces: home, category, `/search`, `/stores/[slug]`) and the store
                has at least one review — `getStoreRating` returns `null` averages rather
                than a fake 0, and a 0.0★ badge would misread as "bad", not "unrated".
              */}
              {item.storeRating && item.storeRating.count > 0 && (
                <span>· ★{item.storeRating.overall.toFixed(1)} ({item.storeRating.count})</span>
              )}
              {/* Design audit (Phase 6.5 finding #3) — "jumlah tersewa", opt-in via
                  `rentedCount` (undefined unless a caller merged `getRentedCounts`; `0` just
                  doesn't render the clause, same convention as the rating above). */}
              {Boolean(item.rentedCount) && <span>· {item.rentedCount}x disewa</span>}
            </div>
            {/*
              Design audit (Phase 6.5 finding #4) — price is the primary decision signal on a
              rental marketplace card, so it needs to outweigh the item name, not match it.
            */}
            {item.cheapestPrice !== null && (
              <span className="text-base font-semibold text-primary">
                {formatRupiah(item.cheapestPrice)}{" "}
                <span className="text-xs font-normal text-muted-foreground">mulai</span>
              </span>
            )}
          </div>
        </Link>
      ))}
    </div>
  );
}
