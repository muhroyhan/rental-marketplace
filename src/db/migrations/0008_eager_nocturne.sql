CREATE TYPE "public"."booking_type" AS ENUM('instant', 'standard', 'delay');--> statement-breakpoint
CREATE TABLE "notification_dispatch" (
	"id" text PRIMARY KEY NOT NULL,
	"dedupe_key" text NOT NULL,
	"channel" text NOT NULL,
	"recipient_id" text,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "store_hour_override" ALTER COLUMN "date" SET DATA TYPE date;--> statement-breakpoint
ALTER TABLE "item" ADD COLUMN "booking_type" "booking_type" DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "cancel_counter" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "store" ADD COLUMN "cancel_counter_reset_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_line" ADD COLUMN "booking_type" "booking_type" DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_line" ADD COLUMN "dispute_window_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_line" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ledger_transaction" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_dispatch_dedupe_key_unique" ON "notification_dispatch" USING btree ("dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transaction_idempotency_key_unique" ON "ledger_transaction" USING btree ("idempotency_key");