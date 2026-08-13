import type { Executor } from "@/db/executor";
import type { Rupiah } from "@/lib/money";

/**
 * Search behind an interface (plan §2): Postgres FTS+trigram+PostGIS is the driver here,
 * Typesense is the swap-in "if volume grows" — plan §2's own words. Shaped after
 * `DeliveryProvider`/`PayoutProvider`: one interface, a concrete Postgres driver, a factory
 * that picks it. The difference from those two is that this driver talks to OUR database,
 * not an external API — `search()` therefore takes an `Executor` rather than closing over
 * one at construction, so it can run inside a caller's own transaction if one ever needs to.
 */

export type SearchSort = "relevance" | "popular" | "price_asc" | "price_desc" | "distance";

export type SearchQuery = {
  /** Free-text query. Omit for a pure filter/browse (category, city, radius) with no ranking term. */
  q?: string;
  categorySlug?: string;
  /** Plain text match on `store.city` — mutually exclusive with `near` in practice, both may be set but `near` decides distance sort/display. */
  city?: string;
  /** PostGIS radius filter — `ST_DWithin` on `store.location`, which is NULL for any store without a pinpoint (Fase 14) and therefore never matches. */
  near?: { lat: number; lng: number; radiusKm: number };
  minPrice?: Rupiah;
  maxPrice?: Rupiah;
  sort?: SearchSort;
  cursor?: string;
  limit?: number;
};

export type SearchResultItem = {
  id: string;
  slug: string;
  name: string;
  city: string;
  province: string;
  /** Needed by the PAGE to group results by store and fetch `getStoreRating` once per store (audit U1.5), not once per item. */
  storeId: string;
  storeSlug: string;
  storeName: string;
  imageUrl: string | null;
  cheapestPrice: Rupiah | null;
  /** Present only when `near` was given. */
  distanceKm?: number;
};

export type SearchResult = { items: SearchResultItem[]; nextCursor: string | null };

export interface SearchProvider {
  readonly name: "postgres" | "typesense";
  search(executor: Executor, query: SearchQuery): Promise<SearchResult>;
}
