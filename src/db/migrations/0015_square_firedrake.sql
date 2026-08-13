CREATE TYPE "public"."withdrawal_scope" AS ENUM('renter', 'vendor');--> statement-breakpoint
CREATE TYPE "public"."withdrawal_state" AS ENUM('pending', 'processing', 'paid', 'failed', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."ledger_account_kind" ADD VALUE IF NOT EXISTS 'vendor_available_reserved' BEFORE 'deposit_held';--> statement-breakpoint
CREATE TABLE "withdrawal_history" (
	"id" text PRIMARY KEY NOT NULL,
	"withdrawal_request_id" text NOT NULL,
	"from_state" "withdrawal_state",
	"to_state" "withdrawal_state" NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawal_request" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" "withdrawal_scope" NOT NULL,
	"scope_id" text NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"state" "withdrawal_state" DEFAULT 'pending' NOT NULL,
	"bank_info_id" text NOT NULL,
	"provider_reference" text,
	"failure_reason" text,
	"dispatched_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "withdrawal_history" ADD CONSTRAINT "withdrawal_history_withdrawal_request_id_withdrawal_request_id_fk" FOREIGN KEY ("withdrawal_request_id") REFERENCES "public"."withdrawal_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_request_bank_info_id_user_bank_info_id_fk" FOREIGN KEY ("bank_info_id") REFERENCES "public"."user_bank_info"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "withdrawal_history_request_idx" ON "withdrawal_history" USING btree ("withdrawal_request_id");--> statement-breakpoint
CREATE INDEX "withdrawal_request_scope_idx" ON "withdrawal_request" USING btree ("scope","scope_id","state");--> statement-breakpoint
CREATE INDEX "withdrawal_request_state_idx" ON "withdrawal_request" USING btree ("state","dispatched_at");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- K3 / P3.3 — at most ONE withdrawal in flight per account.
--
-- Debiting inside the validating transaction (P3.2) already stops an OVERDRAW: two
-- concurrent requests both read and both write `ledger_entry`, so SSI aborts the loser with
-- 40001. It does NOT stop two requests that both genuinely fit from dispatching two separate
-- payouts — two transfers, two fees, two things to reconcile. This index makes "one at a
-- time" a fact rather than an intention, exactly as `debt_claim_one_open`,
-- `payment_intent_one_active_checkout`, `reschedule_request_one_active` and
-- `dispute_one_open_per_line` do for their own lifecycles.
--
-- Drizzle's TS schema cannot express a WHERE predicate on an index, so it lives here —
-- same reasoning as migrations 0001, 0005, 0012 and 0014 (review A2 Fase 3).
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "withdrawal_one_in_flight"
  ON "withdrawal_request" ("scope", "scope_id")
  WHERE ("state" IN ('pending', 'processing'));--> statement-breakpoint

-- A payout is money leaving the system; a non-positive amount is a caller bug, and the
-- ledger's sum-zero trigger would happily accept one.
ALTER TABLE "withdrawal_request" ADD CONSTRAINT "withdrawal_amount_positive"
  CHECK ("amount" > 0);
