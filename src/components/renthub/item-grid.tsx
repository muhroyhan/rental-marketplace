import Link from "next/link";
import Image from "next/image";
import { formatRupiah } from "@/lib/money";
import type { ItemSummary } from "@/modules/catalog/queries";

export function ItemGrid({ items }: { items: ItemSummary[] }) {
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
      {items.map((item) => (
        <Link
          key={item.id}
          href={`/items/${item.slug}`}
          className="flex flex-col gap-2 rounded-xl border border-border p-2 transition-colors hover:bg-muted"
        >
          <div className="relative aspect-square overflow-hidden rounded-lg bg-muted">
            {item.imageUrl && (
              <Image
                src={item.imageUrl}
                alt={item.name}
                fill
                sizes="(min-width: 1024px) 25vw, 50vw"
                className="object-cover"
              />
            )}
          </div>
          <div className="flex flex-col">
            <span className="line-clamp-1 text-sm font-medium">{item.name}</span>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>{item.city}</span>
              {/*
                Audit U1.5 — `getStoreRating` existed since Fase 10 with zero discovery
                call-sites. Only rendered when a caller actually fetched it (currently
                `/search` and `/stores/[slug]`) and the store has at least one review —
                `getStoreRating` returns `null` averages rather than a fake 0, and a 0.0★
                badge would misread as "bad", not "unrated".
              */}
              {item.storeRating && item.storeRating.count > 0 && (
                <span>· ★{item.storeRating.overall.toFixed(1)} ({item.storeRating.count})</span>
              )}
            </div>
            {item.cheapestPrice !== null && (
              <span className="text-sm font-semibold">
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
