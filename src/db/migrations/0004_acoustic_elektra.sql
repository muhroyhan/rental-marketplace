CREATE TYPE "public"."order_line_status" AS ENUM('awaitingPayment', 'pendingVerification', 'awaitingConfirmation', 'awaitingReschedulePayment', 'waitingForDelivery', 'waitingForPickup', 'outForDelivery', 'renting', 'returned', 'completed', 'disputed', 'cancelled', 'declined');--> statement-breakpoint
CREATE TYPE "public"."debt_claim_state" AS ENUM('outstanding', 'attached', 'settled', 'released');--> statement-breakpoint
CREATE TYPE "public"."payment_intent_state" AS ENUM('pending', 'awaiting_gateway', 'succeeded', 'failed', 'cancelled', 'expired');--> statement-breakpoint
ALTER TYPE "public"."ledger_account_kind" ADD VALUE 'renter_balance_reserved' BEFORE 'vendor_pending';--> statement-breakpoint
ALTER TYPE "public"."ledger_transaction_kind" ADD VALUE 'balance_hold' BEFORE 'debt_settlement';--> statement-breakpoint
ALTER TYPE "public"."ledger_transaction_kind" ADD VALUE 'balance_release' BEFORE 'debt_settlement';--> statement-breakpoint
CREATE TABLE "order" (
	"id" text PRIMARY KEY NOT NULL,
	"renter_id" text NOT NULL,
	"cart_id" text,
	"promo_code_id" text,
	"promo_usage_id" text,
	"promo_discount" bigint DEFAULT 0 NOT NULL,
	"promo_discount_borne_by_platform" bigint DEFAULT 0 NOT NULL,
	"captured_total" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_line" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"item_id" text NOT NULL,
	"store_id" text NOT NULL,
	"delivery_group_ref" text,
	"qty" integer NOT NULL,
	"period" "tstzrange" NOT NULL,
	"status" "order_line_status" DEFAULT 'awaitingPayment' NOT NULL,
	"cancel_reason" text,
	"unit_price" bigint NOT NULL,
	"billing_unit_hours" integer NOT NULL,
	"billing_units" integer NOT NULL,
	"rent_subtotal" bigint NOT NULL,
	"renter_fee" bigint NOT NULL,
	"deposit_total" bigint NOT NULL,
	"delivery_fee" bigint NOT NULL,
	"tax_amount" bigint DEFAULT 0 NOT NULL,
	"vendor_fee_rate" real NOT NULL,
	"vendor_fee" bigint NOT NULL,
	"promo_discount" bigint DEFAULT 0 NOT NULL,
	"promo_discount_borne_by_platform" bigint DEFAULT 0 NOT NULL,
	"captured_total" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_line_status_history" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"from_status" "order_line_status",
	"to_status" "order_line_status" NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "debt_claim" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"amount" bigint NOT NULL,
	"state" "debt_claim_state" DEFAULT 'outstanding' NOT NULL,
	"attached_order_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "payment_intent" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"state" "payment_intent_state" DEFAULT 'pending' NOT NULL,
	"amount" bigint NOT NULL,
	"balance_portion" bigint DEFAULT 0 NOT NULL,
	"gateway_portion" bigint DEFAULT 0 NOT NULL,
	"gateway_reference" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_event" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"provider_event_id" text NOT NULL,
	"payload" text,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order" ADD CONSTRAINT "order_renter_id_user_id_fk" FOREIGN KEY ("renter_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order" ADD CONSTRAINT "order_promo_code_id_promo_code_id_fk" FOREIGN KEY ("promo_code_id") REFERENCES "public"."promo_code"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order" ADD CONSTRAINT "order_promo_usage_id_promo_code_usage_id_fk" FOREIGN KEY ("promo_usage_id") REFERENCES "public"."promo_code_usage"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_line" ADD CONSTRAINT "order_line_order_id_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_line" ADD CONSTRAINT "order_line_item_id_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."item"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_line" ADD CONSTRAINT "order_line_store_id_store_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."store"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_line_status_history" ADD CONSTRAINT "order_line_status_history_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debt_claim" ADD CONSTRAINT "debt_claim_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debt_claim" ADD CONSTRAINT "debt_claim_attached_order_id_order_id_fk" FOREIGN KEY ("attached_order_id") REFERENCES "public"."order"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_intent" ADD CONSTRAINT "payment_intent_order_id_order_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."order"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_renter_idx" ON "order" USING btree ("renter_id");--> statement-breakpoint
CREATE INDEX "order_line_order_idx" ON "order_line" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_line_status_idx" ON "order_line" USING btree ("status");--> statement-breakpoint
CREATE INDEX "order_line_status_history_line_idx" ON "order_line_status_history" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "debt_claim_user_idx" ON "debt_claim" USING btree ("user_id","state");--> statement-breakpoint
CREATE INDEX "payment_intent_order_idx" ON "payment_intent" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_event_provider_event_unique" ON "webhook_event" USING btree ("provider","provider_event_id");--> statement-breakpoint
ALTER TABLE "reservation" ADD CONSTRAINT "reservation_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE restrict ON UPDATE no action;