-- Constraints that Drizzle's TS schema cannot express. They live here so `db:migrate`
-- reproduces them on any database; `db:push` would silently drop them (review A2).

-- ---------------------------------------------------------------------------
-- A2: GiST has no default operator class for equality on text/integer — that is
-- btree territory. Without this extension the exclusion constraint below fails with
-- "data type text has no default operator class for access method gist".
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- A3: pin half-open `[)` bounds. With inclusive upper bounds a rental ending 12:00
-- and one starting 12:00 both contain 12:00, so `&&` reports an overlap and the
-- back-to-back booking is wrongly rejected. `tstzrange(a,b)` defaults to `[)`, which
-- means a code path that forgets the bound is accidentally right and one that writes
-- '[]' explicitly is wrong with no error — so enforce it rather than trust callers.
-- ---------------------------------------------------------------------------
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_period_halfopen"
  CHECK (lower_inc("period") AND NOT upper_inc("period"));--> statement-breakpoint

ALTER TABLE "reservation" ADD CONSTRAINT "reservation_period_bounded"
  CHECK (lower("period") IS NOT NULL AND upper("period") IS NOT NULL);--> statement-breakpoint

ALTER TABLE "reservation" ADD CONSTRAINT "reservation_slot_index_nonneg"
  CHECK ("slot_index" >= 0);--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- A1: per-SLOT exclusion, not per-item. The plan's original
--   EXCLUDE (item_id WITH =, period WITH &&)
-- forbids any two overlapping active reservations for an item, which silently caps
-- every item at quantity 1 no matter how many units the vendor owns. Adding
-- slot_index makes the guarantee "one active reservation per physical unit per
-- instant", which is what the availability formula actually assumes.
--
-- A11: 'blocked' joins the predicate so maintenance/damage windows are enforced by
-- the same mechanism, replacing the period-less item.outstanding_quantity counter.
-- ---------------------------------------------------------------------------
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_no_overlap"
  EXCLUDE USING GIST (
    "item_id" WITH =,
    "slot_index" WITH =,
    "period" WITH &&
  ) WHERE ("state" IN ('hold', 'confirmed', 'blocked'));--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Plan §7.2: double-entry invariant enforced by the database, not by service-layer
-- discipline. DEFERRABLE INITIALLY DEFERRED so a transaction may insert the legs of
-- one transaction in any order and is only judged at COMMIT.
--
-- NOTE (review E3): this enforces BALANCE, not BOUNDS. A refund larger than the
-- original capture still sums to zero and passes here. The `Σrefund ≤ Σcaptured`
-- cap lives in modules/refund/policy.ts.
-- ---------------------------------------------------------------------------
-- Row-level: Postgres only permits FOR EACH ROW on CONSTRAINT TRIGGER (a statement-level
-- one is a syntax error). Because it is deferred to COMMIT, every leg is already visible
-- by the time it runs, so re-checking the same transaction once per leg is redundant but
-- correct.
CREATE OR REPLACE FUNCTION assert_ledger_transaction_balanced() RETURNS TRIGGER AS $$
DECLARE
  entry_sum bigint;
BEGIN
  SELECT COALESCE(SUM(e."amount"), 0)
    INTO entry_sum
    FROM "ledger_entry" e
   WHERE e."ledger_transaction_id" = NEW."ledger_transaction_id";

  IF entry_sum <> 0 THEN
    RAISE EXCEPTION
      'ledger_transaction % is unbalanced: SUM(amount) = %',
      NEW."ledger_transaction_id", entry_sum
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE CONSTRAINT TRIGGER ledger_entry_balanced
  AFTER INSERT ON "ledger_entry"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_transaction_balanced();--> statement-breakpoint

-- Entries are immutable: rewriting or deleting a leg would let a committed transaction
-- drift out of balance without the trigger above ever firing again.
CREATE OR REPLACE FUNCTION reject_ledger_entry_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entry is append-only; post a reversing entry instead'
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

CREATE TRIGGER ledger_entry_immutable
  BEFORE UPDATE OR DELETE ON "ledger_entry"
  FOR EACH ROW
  EXECUTE FUNCTION reject_ledger_entry_mutation();--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- C2: promo quota has the same over-sell shape as inventory. Counting rows in the
-- service layer only holds if every caller happens to read inside the same
-- transaction, so keep a partial index available for the per-user cap and let the
-- promo service take an explicit lock for the global quota.
-- ---------------------------------------------------------------------------
CREATE INDEX "promo_code_usage_consuming_idx"
  ON "promo_code_usage" ("promo_code_id")
  WHERE ("state" IN ('reserved', 'consumed'));
