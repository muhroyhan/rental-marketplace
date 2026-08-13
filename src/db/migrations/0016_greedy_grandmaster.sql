CREATE TABLE "item_view" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"user_id" text NOT NULL,
	"viewed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "latitude" double precision;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "longitude" double precision;--> statement-breakpoint
CREATE INDEX "item_view_user_viewed_idx" ON "item_view" USING btree ("user_id","viewed_at");--> statement-breakpoint
CREATE INDEX "item_view_item_idx" ON "item_view" USING btree ("item_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Fase 14 — search: PostGIS radius, full-text ranking, trigram fallback. Generated
-- columns and extensions Drizzle's TS schema cannot express — same reasoning as
-- migrations 0001, 0005, 0012 and 0014 (review A2 Fase 3). The Postgres image already
-- ships PostGIS (postgis/postgis:17-3.5); this just turns it on for this database.
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS postgis;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint

-- `location` is STORED GENERATED from latitude/longitude, never written directly by the
-- app — the two plain numbers are the single source of truth, so they can never disagree
-- with the geography value radius queries actually filter on. NULL whenever either input
-- is NULL (a store with no pinpoint yet, which is every store created before this fase).
ALTER TABLE "store" ADD COLUMN "location" geography(Point, 4326)
  GENERATED ALWAYS AS (
    CASE WHEN "latitude" IS NOT NULL AND "longitude" IS NOT NULL
      THEN ST_SetSRID(ST_MakePoint("longitude", "latitude"), 4326)::geography
      ELSE NULL
    END
  ) STORED;--> statement-breakpoint

CREATE INDEX "store_location_gix" ON "store" USING GIST ("location");--> statement-breakpoint

-- `simple` config, not `english`/an `indonesian` one — stock PostgreSQL ships no Indonesian
-- snowball dictionary, and guessing a language-specific config for bilingual ID/EN listing
-- text would silently mis-stem the language it does not match. `simple` only lowercases and
-- tokenises, which is honest about what full-text search on this content can promise.
ALTER TABLE "item" ADD COLUMN "search_vector" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce("name", '')), 'A') ||
    setweight(to_tsvector('simple', coalesce("description", '')), 'B')
  ) STORED;--> statement-breakpoint

CREATE INDEX "item_search_vector_gix" ON "item" USING GIN ("search_vector");--> statement-breakpoint

-- Trigram fallback for typo-tolerant matching when FTS finds nothing (`similarity()` /
-- `%` operator) — the gap UI plan §10 flagged ("no ranking, no typo-tolerance") and this
-- fase closes.
CREATE INDEX "item_name_trgm_gix" ON "item" USING GIN ("name" gin_trgm_ops);