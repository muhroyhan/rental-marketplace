"use server";

import { db } from "@/db/client";
import { listItems } from "@/modules/catalog/queries";
import { enrichItemsWithTrustSignals } from "@/lib/enrich-items";
import { toActionResult } from "@/lib/action-result";

/** `cheapestPrice` is a `bigint` (`Rupiah`) — does not cross the Server Action boundary
 * reliably (same convention as `(renter)/cart/actions.ts` and friends), so it's stringified
 * here and rebuilt with `BigInt(...)` client-side. */
export type SerializedFeaturedItem = {
  id: string;
  slug: string;
  name: string;
  city: string;
  province: string;
  storeId: string;
  storeSlug: string;
  storeName: string;
  imageUrl: string | null;
  cheapestPrice: string | null;
  storeRating: { overall: number; count: number } | null;
  rentedCount: number;
};

/**
 * Design audit (Phase 6.5 finding #9) — "feed rekomendasi tanpa akhir". `listItems` already
 * has cursor pagination (`modules/catalog/queries.ts`); this is a thin read-only wrapper so
 * the home page's "Muat lebih banyak" button can call it from the client — no new query
 * logic, no mutation.
 */
export async function loadMoreFeaturedItemsAction(cursor: string) {
  return toActionResult(async () => {
    const { items, nextCursor } = await listItems(db, { limit: 8, cursor });
    const enriched = await enrichItemsWithTrustSignals(db, items);

    const serialized: SerializedFeaturedItem[] = enriched.map((item) => ({
      id: item.id,
      slug: item.slug,
      name: item.name,
      city: item.city,
      province: item.province,
      storeId: item.storeId,
      storeSlug: item.storeSlug,
      storeName: item.storeName,
      imageUrl: item.imageUrl,
      cheapestPrice: item.cheapestPrice === null ? null : item.cheapestPrice.toString(),
      storeRating: item.storeRating ?? null,
      rentedCount: item.rentedCount ?? 0,
    }));

    return { items: serialized, nextCursor };
  });
}
