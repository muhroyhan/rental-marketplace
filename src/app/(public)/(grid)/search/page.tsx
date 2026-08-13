import type { Metadata } from "next";
import { db } from "@/db/client";
import { env } from "@/env";
import { getSession } from "@/lib/session";
import { listRecentlyViewedItems, type ItemSummary } from "@/modules/catalog/queries";
import { getStoreRating } from "@/modules/dispute/review";
import { getDefaultSearchProvider, type SearchSort } from "@/integrations/search";
import { EmptyState } from "@/components/renthub/empty-state";
import { ItemGrid } from "@/components/renthub/item-grid";
import { jsonLd, breadcrumbList, itemList } from "@/lib/structured-data";
import { SearchFilters } from "./search-filters";

type Props = {
  searchParams: Promise<{
    q?: string;
    city?: string;
    lat?: string;
    lng?: string;
    radiusKm?: string;
    sort?: string;
  }>;
};

const SORTS: SearchSort[] = ["relevance", "popular", "price_asc", "price_desc", "distance"];

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const { q } = await searchParams;
  return {
    title: q ? `Hasil pencarian "${q}" — RentHub` : "Pencarian — RentHub",
    // Search-result pages are excluded from indexing to avoid thin/duplicate content —
    // the canonical entry points are the category/item pages themselves.
    robots: { index: false, follow: true },
  };
}

export default async function SearchPage({ searchParams }: Props) {
  const { q, city, lat, lng, radiusKm, sort } = await searchParams;
  const query = q?.trim() ?? "";
  const parsedLat = lat ? Number(lat) : undefined;
  const parsedLng = lng ? Number(lng) : undefined;
  const parsedRadiusKm = radiusKm ? Number(radiusKm) : undefined;
  const near =
    Number.isFinite(parsedLat) && Number.isFinite(parsedLng) && parsedLat !== undefined && parsedLng !== undefined
      ? { lat: parsedLat, lng: parsedLng, radiusKm: Number.isFinite(parsedRadiusKm) ? (parsedRadiusKm ?? 25) : 25 }
      : undefined;
  const resolvedSort = SORTS.includes(sort as SearchSort) ? (sort as SearchSort) : undefined;
  const isBrowsing = query === "" && !near;

  const session = await getSession();
  const [{ items }, recentItems] = await Promise.all([
    isBrowsing
      ? { items: [] }
      : getDefaultSearchProvider().search(db, {
          q: query || undefined,
          city,
          near,
          sort: resolvedSort,
          limit: 24,
        }),
    session ? listRecentlyViewedItems(db, { userId: session.user.id, limit: 12 }) : Promise.resolve([]),
  ]);

  // Audit U1.5 — one `getStoreRating` per UNIQUE store on the page, not per item: a result
  // page commonly has several items from the same toko, and the average is identical for
  // all of them. Reuses `getStoreRating` verbatim; no averaging logic re-implemented here.
  const uniqueStoreIds = [...new Set(items.map((item) => item.storeId))];
  const ratingByStore = new Map(
    await Promise.all(
      uniqueStoreIds.map(async (storeId) => [storeId, await getStoreRating(db, storeId)] as const),
    ),
  );
  const itemsWithRating: ItemSummary[] = items.map((item) => {
    const rating = ratingByStore.get(item.storeId);
    return {
      ...item,
      // `getStoreRating` returns `overall: null` for a zero-review store; narrow that away
      // here rather than widen `ItemSummary.storeRating`'s type to admit it — `ItemGrid`
      // should never have to re-derive "unrated" from a null `overall` it was handed.
      storeRating: rating && rating.overall !== null ? { overall: rating.overall, count: rating.count } : null,
    };
  });

  const url = `${env.APP_URL}/search${query ? `?q=${encodeURIComponent(query)}` : ""}`;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-10">
      <script
        {...jsonLd(
          breadcrumbList([
            { name: "Beranda", url: env.APP_URL },
            { name: "Pencarian", url },
          ]),
        )}
      />
      {items.length > 0 && (
        <script
          {...jsonLd(
            itemList({
              name: `Hasil pencarian "${query}"`,
              items: items.map((item) => ({ name: item.name, url: `${env.APP_URL}/items/${item.slug}` })),
            }),
          )}
        />
      )}

      <SearchFilters
        q={query}
        city={city ?? ""}
        lat={lat ?? ""}
        lng={lng ?? ""}
        radiusKm={radiusKm ?? ""}
        sort={resolvedSort ?? "relevance"}
      />

      <h1 className="text-2xl font-semibold">{query ? `Hasil untuk "${query}"` : "Cari barang untuk disewa"}</h1>

      {isBrowsing ? (
        <EmptyState title="Ketik kata kunci atau atur lokasi untuk mencari" />
      ) : items.length === 0 ? (
        <EmptyState title="Tidak ada hasil untuk pencarian ini" description="Coba hapus filter atau gunakan kata kunci lain." />
      ) : (
        <ItemGrid items={itemsWithRating} />
      )}

      {recentItems.length > 0 && (
        <div className="flex flex-col gap-3 border-t border-border pt-6">
          <h2 className="text-lg font-semibold">Baru dilihat</h2>
          <ItemGrid items={recentItems} />
        </div>
      )}
    </div>
  );
}
