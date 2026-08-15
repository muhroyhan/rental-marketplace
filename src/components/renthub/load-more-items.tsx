"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ItemGrid } from "@/components/renthub/item-grid";
import type { ItemSummary } from "@/modules/catalog/queries";
import { loadMoreFeaturedItemsAction, type SerializedFeaturedItem } from "@/app/(public)/(grid)/load-more-items-action";

function toItemSummary(row: SerializedFeaturedItem): ItemSummary {
  return { ...row, cheapestPrice: row.cheapestPrice === null ? null : BigInt(row.cheapestPrice) };
}

/**
 * Design audit (Phase 6.5 finding #9) — "feed rekomendasi tanpa akhir" on the home page.
 * Server-rendered `initialItems` hydrate this client component so the first paint stays
 * a normal SSR page; every "Muat lebih banyak" click after that calls the read-only
 * `loadMoreFeaturedItemsAction` and appends.
 */
export function LoadMoreItems({
  initialItems,
  initialCursor,
}: {
  initialItems: ItemSummary[];
  initialCursor: string | null;
}) {
  const [items, setItems] = useState(initialItems);
  const [cursor, setCursor] = useState(initialCursor);
  const [pending, startTransition] = useTransition();

  function loadMore() {
    if (!cursor) return;
    startTransition(async () => {
      const result = await loadMoreFeaturedItemsAction(cursor);
      if (!result.ok) {
        toast.error(result.error.message);
        return;
      }
      setItems((prev) => [...prev, ...result.value.items.map(toItemSummary)]);
      setCursor(result.value.nextCursor);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <ItemGrid items={items} />
      {cursor && (
        <Button variant="outline" className="self-center" disabled={pending} onClick={loadMore}>
          {pending ? "Memuat..." : "Muat lebih banyak"}
        </Button>
      )}
    </div>
  );
}
