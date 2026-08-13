import { PostgresSearchProvider } from "./postgres-provider";
import type { SearchProvider } from "./types";

export type { SearchProvider, SearchQuery, SearchResult, SearchResultItem, SearchSort } from "./types";
export { PostgresSearchProvider } from "./postgres-provider";

const provider = new PostgresSearchProvider();

/** Postgres is the only driver (plan §2's Typesense swap-in is not built — mirrors `getDefaultGateway`). */
export function getDefaultSearchProvider(): SearchProvider {
  return provider;
}
