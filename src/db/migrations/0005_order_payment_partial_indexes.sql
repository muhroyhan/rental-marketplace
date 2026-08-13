-- Partial unique indexes. Drizzle's TS schema cannot express a WHERE predicate on an
-- index, so these live here — same reasoning as migration 0001's exclusion constraint
-- and ledger triggers (review A2).

-- ---------------------------------------------------------------------------
-- H4 — at most ONE live payment intent per order (review C5).
--
-- Without this, "Bayar lagi" after a gateway timeout mints a second intent while the
-- first may still succeed at Midtrans, producing two captures for one order. Both would
-- balance perfectly, so the ledger's sum-zero trigger would never notice (E3: balance is
-- not bounds). Retrying must therefore cancel the old intent first; this index makes
-- forgetting to do so an error rather than a silent double charge.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "payment_intent_one_active"
  ON "payment_intent" ("order_id")
  WHERE ("state" IN ('pending', 'awaiting_gateway'));--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- H3 — at most ONE open debt claim per user (review E1).
--
-- Plan §7.2 derives balance by aggregating `ledger_entry`, so a negative balance is a
-- computed number with no row to lock: two tabs both read "-50.000" and both attach it,
-- collecting the debt twice. Materialising the claim gives checkout something to take
-- with a conditional UPDATE, and this index is what makes "at most one" true rather than
-- merely intended.
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "debt_claim_one_open"
  ON "debt_claim" ("user_id")
  WHERE ("state" IN ('outstanding', 'attached'));
