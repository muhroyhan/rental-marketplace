import { and, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { Executor } from "@/db/executor";
import { store, category, subcategory, item, itemImage, itemRentalPrice } from "@/db/schema/catalog";
import { publishedItemFilter } from "@/modules/catalog/queries";
import type { SearchProvider, SearchQuery, SearchResult, SearchResultItem } from "./types";

/**
 * Postgres FTS + trigram + PostGIS driver — the MVP `SearchProvider` (plan §2).
 *
 * ## Ranking (the gap UI plan §10 flagged: "no ranking, no typo-tolerance")
 *
 * Two independent signals, both applied whenever `q` is given:
 *  - `search_vector @@ websearch_to_tsquery('simple', q)` — real full-text match, ranked by
 *    `ts_rank` (name weighted 'A', description 'B' — the generated column in migration
 *    0016 already encodes that).
 *  - `similarity(name, q) > 0.2` (`pg_trgm`) — typo-tolerant fallback so a query one letter
 *    off from the real name still finds it, which FTS alone would miss.
 * A row matching EITHER counts; ranking prefers FTS matches (rank > 0) and falls back to
 * trigram similarity, so a good FTS hit never loses to a mediocre fuzzy one.
 *
 * `simple`, not an `indonesian` config: stock PostgreSQL ships no Indonesian stemming
 * dictionary, and guessing a config for bilingual ID/EN listing text would silently
 * mis-stem whichever language it does not match (migration 0016's own comment).
 *
 * ## Why ORDER BY repeats expressions instead of referencing SELECT aliases
 *
 * Drizzle aliases an ad-hoc `sql<T>` select field with the EXACT (case-sensitive, quoted)
 * JS key — `distanceMeters` becomes `"distanceMeters"` in the generated SQL, and an
 * unquoted `ORDER BY distanceMeters` would fold to lowercase and silently not match,
 * sorting by nothing. Repeating the expression sidesteps that class of bug entirely rather
 * than getting the quoting exactly right by hand.
 *
 * ## Pagination
 *
 * Ranked results have no stable monotonic column to key a cursor off (unlike
 * `catalog.queries.listItems`'s `updatedAt`), so the cursor here is a plain offset — honest
 * about what it is rather than dressed up as a keyset cursor it is not. Fine at this
 * project's scale; a Typesense driver would replace this with its own cursor semantics
 * entirely, which is the whole point of the interface.
 */
export class PostgresSearchProvider implements SearchProvider {
  readonly name = "postgres" as const;

  async search(executor: Executor, query: SearchQuery): Promise<SearchResult> {
    const limit = query.limit ?? 24;
    const offset = query.cursor ? Number(query.cursor) : 0;

    const conditions: SQL[] = [publishedItemFilter()];
    if (query.categorySlug) conditions.push(eq(category.slug, query.categorySlug));
    if (query.city) conditions.push(sql`${store.city} ILIKE ${`%${query.city}%`}`);
    if (query.near) {
      const { lat, lng, radiusKm } = query.near;
      conditions.push(
        sql`ST_DWithin("store"."location", ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography, ${radiusKm * 1000})`,
      );
    }

    const hasText = Boolean(query.q);
    if (query.q) {
      conditions.push(sql`(
        "item"."search_vector" @@ websearch_to_tsquery('simple', ${query.q})
        OR similarity("item"."name", ${query.q}) > 0.2
      )`);
    }

    const priceHaving: SQL[] = [];
    if (query.minPrice !== undefined) priceHaving.push(gte(sql`min(${itemRentalPrice.pricePerUnit})`, query.minPrice));
    if (query.maxPrice !== undefined) priceHaving.push(lte(sql`min(${itemRentalPrice.pricePerUnit})`, query.maxPrice));

    // Built once, reused verbatim in both SELECT and ORDER BY (see class doc comment).
    const distanceExpr = query.near
      ? sql<number | null>`ST_Distance("store"."location", ST_SetSRID(ST_MakePoint(${query.near.lng}, ${query.near.lat}), 4326)::geography)`
      : sql<number | null>`NULL`;
    const rankExpr = query.q
      ? sql<number>`ts_rank("item"."search_vector", websearch_to_tsquery('simple', ${query.q}))`
      : sql<number>`0`;
    /**
     * Correlated subquery rather than a joined CTE — this project favours a small honest
     * repeat over a subquery-as-join-target, which Drizzle's query builder cannot express
     * without dropping to raw SQL for the whole join clause anyway. "Popular" = total
     * COMPLETED rentals ever, not a rolling window — simpler and stabler than a
     * recency-weighted score, and this bucket's scope is "a working filter", not a ranking
     * algorithm.
     */
    const popularityExpr = sql<number>`(
      SELECT count(*)::int FROM order_line
       WHERE order_line.item_id = "item"."id" AND order_line.status = 'completed'
    )`;

    const orderBy = orderByFor({
      sort: query.sort,
      hasText,
      hasNear: Boolean(query.near),
      distanceExpr,
      rankExpr,
      popularityExpr,
    });

    const rows = await executor
      .select({
        id: item.id,
        slug: item.slug,
        name: item.name,
        updatedAt: item.updatedAt,
        storeId: store.id,
        storeSlug: store.slug,
        storeName: store.name,
        city: store.city,
        province: store.province,
        cheapestPrice: sql<string | null>`min(${itemRentalPrice.pricePerUnit})`,
        distanceMeters: distanceExpr,
      })
      .from(item)
      .innerJoin(store, eq(item.storeId, store.id))
      .innerJoin(subcategory, eq(item.subcategoryId, subcategory.id))
      .innerJoin(category, eq(subcategory.categoryId, category.id))
      .leftJoin(itemRentalPrice, eq(itemRentalPrice.itemId, item.id))
      .where(and(...conditions))
      .groupBy(item.id, store.id)
      .having(priceHaving.length > 0 ? and(...priceHaving) : undefined)
      .orderBy(...orderBy)
      .limit(limit + 1)
      .offset(offset);

    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? String(offset + limit) : null;
    if (page.length === 0) return { items: [], nextCursor: null };

    const images = await executor
      .select({ itemId: itemImage.itemId, url: itemImage.url })
      .from(itemImage)
      .where(inArray(itemImage.itemId, page.map((row) => row.id)))
      .orderBy(itemImage.sortOrder);
    const imageByItem = new Map<string, string>();
    for (const image of images) if (!imageByItem.has(image.itemId)) imageByItem.set(image.itemId, image.url);

    const items: SearchResultItem[] = page.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      city: row.city,
      province: row.province,
      storeId: row.storeId,
      storeSlug: row.storeSlug,
      storeName: row.storeName,
      imageUrl: imageByItem.get(row.id) ?? null,
      cheapestPrice: row.cheapestPrice === null ? null : BigInt(row.cheapestPrice),
      ...(query.near && row.distanceMeters !== null ? { distanceKm: row.distanceMeters / 1000 } : {}),
    }));

    return { items, nextCursor };
  }
}

function orderByFor(input: {
  sort: SearchQuery["sort"];
  hasText: boolean;
  hasNear: boolean;
  distanceExpr: SQL<number | null>;
  rankExpr: SQL<number>;
  popularityExpr: SQL<number>;
}): SQL[] {
  const sort = input.sort ?? (input.hasText ? "relevance" : input.hasNear ? "distance" : "relevance");

  switch (sort) {
    case "popular":
      return [sql`${input.popularityExpr} DESC`, desc(item.updatedAt)];
    case "price_asc":
      return [sql`min(${itemRentalPrice.pricePerUnit}) ASC NULLS LAST`];
    case "price_desc":
      return [sql`min(${itemRentalPrice.pricePerUnit}) DESC NULLS LAST`];
    case "distance":
      return input.hasNear ? [sql`${input.distanceExpr} ASC NULLS LAST`] : [desc(item.updatedAt)];
    case "relevance":
    default:
      return input.hasText
        ? [sql`${input.rankExpr} DESC`, sql`${input.popularityExpr} DESC`]
        : [desc(item.updatedAt)];
  }
}
