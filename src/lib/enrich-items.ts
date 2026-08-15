import type { Executor } from "@/db/executor";
import { getRentedCounts, type ItemSummary } from "@/modules/catalog/queries";
import { getStoreRating } from "@/modules/dispute/review";

/**
 * The `storeRating`/`rentedCount` merge every catalog page (`(grid)/page.tsx`,
 * `categories/[slug]/page.tsx`, `(grid)/search/page.tsx`, `stores/[slug]/page.tsx`, and the
 * home page's "load more" action) repeats verbatim — one `getStoreRating` per unique store on
 * the page and one batched `getRentedCounts` call, both merged onto the already-fetched
 * `ItemSummary[]`. Pulled out once here (Phase 9a) instead of copy-pasted a fifth time.
 */
export async function enrichItemsWithTrustSignals(executor: Executor, items: ItemSummary[]): Promise<ItemSummary[]> {
  if (items.length === 0) return items;

  const uniqueStoreIds = [...new Set(items.map((item) => item.storeId))];
  const [ratingEntries, rentedCounts] = await Promise.all([
    Promise.all(uniqueStoreIds.map(async (storeId) => [storeId, await getStoreRating(executor, storeId)] as const)),
    getRentedCounts(
      executor,
      items.map((item) => item.id),
    ),
  ]);
  const ratingByStore = new Map(ratingEntries);

  return items.map((item) => {
    const rating = ratingByStore.get(item.storeId);
    return {
      ...item,
      storeRating: rating && rating.overall !== null ? { overall: rating.overall, count: rating.count } : null,
      rentedCount: rentedCounts.get(item.id) ?? 0,
    };
  });
}
