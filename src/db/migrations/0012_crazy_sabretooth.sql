CREATE TYPE "public"."reschedule_kind" AS ENUM('reschedule', 'extend');--> statement-breakpoint
CREATE TYPE "public"."reschedule_request_state" AS ENUM('pending', 'awaitingPayment', 'applied', 'declined', 'expired', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."payment_intent_purpose" AS ENUM('checkout', 'reschedule');--> statement-breakpoint
CREATE TABLE "reschedule_request" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"kind" "reschedule_kind" NOT NULL,
	"state" "reschedule_request_state" DEFAULT 'pending' NOT NULL,
	"requested_period" "tstzrange" NOT NULL,
	"new_unit_price" bigint NOT NULL,
	"new_billing_units" integer NOT NULL,
	"new_rent_subtotal" bigint NOT NULL,
	"new_renter_fee" bigint NOT NULL,
	"new_vendor_fee" bigint NOT NULL,
	"price_delta" bigint NOT NULL,
	"payment_intent_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- I5: added nullable, backfilled from the period the line was ORIGINALLY booked for, then
-- pinned NOT NULL. A bare `ADD COLUMN … NOT NULL` fails outright on a non-empty table, and
-- existing rows have never been rescheduled, so `lower(period)` is exactly their anchor.
ALTER TABLE "order_line" ADD COLUMN "refund_anchor_at" timestamp with time zone;--> statement-breakpoint
UPDATE "order_line" SET "refund_anchor_at" = lower("period") WHERE "refund_anchor_at" IS NULL;--> statement-breakpoint
ALTER TABLE "order_line" ALTER COLUMN "refund_anchor_at" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "order_line" ADD COLUMN "renter_fee_rate" real DEFAULT 0.05 NOT NULL;--> statement-breakpoint
ALTER TABLE "order_line" ADD COLUMN "refunded_total" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reservation" ADD COLUMN "reschedule_request_id" text;--> statement-breakpoint
ALTER TABLE "payment_intent" ADD COLUMN "purpose" "payment_intent_purpose" DEFAULT 'checkout' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_intent" ADD COLUMN "order_line_id" text;--> statement-breakpoint
ALTER TABLE "reschedule_request" ADD CONSTRAINT "reschedule_request_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reschedule_request_line_idx" ON "reschedule_request" USING btree ("order_line_id","state");--> statement-breakpoint
CREATE INDEX "reschedule_request_expires_idx" ON "reschedule_request" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_reschedule_request_id_reschedule_request_id_fk" FOREIGN KEY ("reschedule_request_id") REFERENCES "public"."reschedule_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_intent" ADD CONSTRAINT "payment_intent_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Partial indexes and CHECKs Drizzle's TS schema cannot express — same reasoning as
-- migrations 0001 and 0005 (review A2 Fase 3).
-- ---------------------------------------------------------------------------

-- H4 rescoped for I2. The old index was `UNIQUE (order_id) WHERE state IN (pending,
-- awaiting_gateway)` — "at most one live intent per order". That is still exactly right
-- for CHECKOUT, but it would also make a second line's reschedule intent collide with the
-- first line's (23505) for reasons that have nothing to do with double-charging a
-- checkout. Split into two guarantees instead of loosening one.
DROP INDEX IF EXISTS "payment_intent_one_active";--> statement-breakpoint

CREATE UNIQUE INDEX "payment_intent_one_active_checkout"
  ON "payment_intent" ("order_id")
  WHERE ("state" IN ('pending', 'awaiting_gateway') AND "purpose" = 'checkout');--> statement-breakpoint

-- One live reschedule intent per ORDER LINE. A reschedule is always line-scoped (F2), so
-- this is the same "no double charge" guarantee at the granularity the money actually has.
CREATE UNIQUE INDEX "payment_intent_one_active_reschedule"
  ON "payment_intent" ("order_line_id")
  WHERE ("state" IN ('pending', 'awaiting_gateway') AND "purpose" = 'reschedule');--> statement-breakpoint

-- A reschedule intent without a line, or a checkout intent with one, would silently escape
-- both indexes above and land back in D1/D2/D3 territory.
ALTER TABLE "payment_intent" ADD CONSTRAINT "payment_intent_purpose_line_consistent"
  CHECK (
    ("purpose" = 'checkout'   AND "order_line_id" IS NULL) OR
    ("purpose" = 'reschedule' AND "order_line_id" IS NOT NULL)
  );--> statement-breakpoint

-- E2: at most ONE reschedule request in flight per line. Without this, two tabs each take
-- a target hold for the same line and the loser's hold is never released by anything.
CREATE UNIQUE INDEX "reschedule_request_one_active"
  ON "reschedule_request" ("order_line_id")
  WHERE ("state" IN ('pending', 'awaitingPayment'));--> statement-breakpoint

ALTER TABLE "reschedule_request" ADD CONSTRAINT "reschedule_request_period_halfopen"
  CHECK (lower_inc("requested_period") AND NOT upper_inc("requested_period"));--> statement-breakpoint

ALTER TABLE "reschedule_request" ADD CONSTRAINT "reschedule_request_period_bounded"
  CHECK (lower("requested_period") IS NOT NULL AND upper("requested_period") IS NOT NULL);