CREATE TYPE "public"."dispute_opener_role" AS ENUM('renter', 'vendor');--> statement-breakpoint
CREATE TYPE "public"."dispute_state" AS ENUM('open', 'resolved', 'withdrawn');--> statement-breakpoint
ALTER TYPE "public"."ledger_transaction_kind" ADD VALUE IF NOT EXISTS 'dispute_resolution' BEFORE 'adjustment';--> statement-breakpoint
CREATE TABLE "deposit_settlement" (
	"id" text PRIMARY KEY NOT NULL,
	"dispute_id" text NOT NULL,
	"order_line_id" text NOT NULL,
	"deposit_to_vendor" bigint NOT NULL,
	"deposit_to_renter" bigint NOT NULL,
	"vendor_deduction" bigint DEFAULT 0 NOT NULL,
	"unrecovered_vendor_claim" bigint DEFAULT 0 NOT NULL,
	"unrecovered_renter_claim" bigint DEFAULT 0 NOT NULL,
	"decided_by_admin_id" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dispute" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"opened_by_user_id" text NOT NULL,
	"opened_by_role" "dispute_opener_role" NOT NULL,
	"state" "dispute_state" DEFAULT 'open' NOT NULL,
	"reason" text NOT NULL,
	"claim_amount" bigint DEFAULT 0 NOT NULL,
	"resolved_by_admin_id" text,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dispute_message" (
	"id" text PRIMARY KEY NOT NULL,
	"dispute_id" text NOT NULL,
	"sender_user_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dispute_status_history" (
	"id" text PRIMARY KEY NOT NULL,
	"dispute_id" text NOT NULL,
	"from_state" "dispute_state",
	"to_state" "dispute_state" NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"order_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"store_id" text NOT NULL,
	"item_id" text NOT NULL,
	"accuracy" integer NOT NULL,
	"function" integer NOT NULL,
	"communication" integer NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviewed_user" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"reviewee_id" text NOT NULL,
	"rating" integer NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deposit_settlement" ADD CONSTRAINT "deposit_settlement_dispute_id_dispute_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."dispute"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposit_settlement" ADD CONSTRAINT "deposit_settlement_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute" ADD CONSTRAINT "dispute_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute" ADD CONSTRAINT "dispute_opened_by_user_id_user_id_fk" FOREIGN KEY ("opened_by_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute_message" ADD CONSTRAINT "dispute_message_dispute_id_dispute_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."dispute"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute_message" ADD CONSTRAINT "dispute_message_sender_user_id_user_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute_status_history" ADD CONSTRAINT "dispute_status_history_dispute_id_dispute_id_fk" FOREIGN KEY ("dispute_id") REFERENCES "public"."dispute"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_order_id_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_reviewer_id_user_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_store_id_store_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."store"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review" ADD CONSTRAINT "review_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."item"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviewed_user" ADD CONSTRAINT "reviewed_user_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviewed_user" ADD CONSTRAINT "reviewed_user_reviewer_id_user_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviewed_user" ADD CONSTRAINT "reviewed_user_reviewee_id_user_id_fk" FOREIGN KEY ("reviewee_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deposit_settlement_line_idx" ON "deposit_settlement" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "dispute_line_state_idx" ON "dispute" USING btree ("order_line_id","state");--> statement-breakpoint
CREATE INDEX "dispute_message_dispute_idx" ON "dispute_message" USING btree ("dispute_id","created_at");--> statement-breakpoint
CREATE INDEX "dispute_status_history_dispute_idx" ON "dispute_status_history" USING btree ("dispute_id");--> statement-breakpoint
CREATE INDEX "review_store_idx" ON "review" USING btree ("store_id");--> statement-breakpoint
CREATE INDEX "review_item_idx" ON "review" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "reviewed_user_reviewee_idx" ON "reviewed_user" USING btree ("reviewee_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Partial / plain unique indexes and CHECKs Drizzle's TS schema cannot express — same
-- reasoning as migrations 0001, 0005 and 0012 (review A2 Fase 3).
-- ---------------------------------------------------------------------------

-- At most ONE live claim per order line. Without this, the renter and the vendor opening at
-- the same instant would both land a row: the second's guarded status UPDATE fails only
-- because the FIRST already moved the line, and a different interleaving lets both through.
CREATE UNIQUE INDEX "dispute_one_open_per_line"
  ON "dispute" ("order_line_id")
  WHERE ("state" = 'open');--> statement-breakpoint

-- Plan §8 point 11: one review per order line, per direction. A service-layer existence
-- check is a read-then-write two submits can race straight through (review D1 Fase 6).
CREATE UNIQUE INDEX "review_one_per_order_line" ON "review" ("order_line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reviewed_user_one_per_order_line" ON "reviewed_user" ("order_line_id");--> statement-breakpoint

-- Ratings are 1-5 on every axis. Enforced here as well as in `assertRating` because a
-- review is a permanent public record: a bad write path should fail, not publish a 0.
ALTER TABLE "review" ADD CONSTRAINT "review_rating_range" CHECK (
  "accuracy" BETWEEN 1 AND 5 AND "function" BETWEEN 1 AND 5 AND "communication" BETWEEN 1 AND 5
);--> statement-breakpoint

ALTER TABLE "reviewed_user" ADD CONSTRAINT "reviewed_user_rating_range"
  CHECK ("rating" BETWEEN 1 AND 5);--> statement-breakpoint

-- Every figure in a settlement is money that was actually posted, so the obvious sign
-- errors are rejected by the database rather than trusted to the service layer.
ALTER TABLE "deposit_settlement" ADD CONSTRAINT "deposit_settlement_nonneg" CHECK (
  "deposit_to_vendor" >= 0 AND "deposit_to_renter" >= 0 AND "vendor_deduction" >= 0
  AND "unrecovered_vendor_claim" >= 0 AND "unrecovered_renter_claim" >= 0
);
