CREATE TYPE "public"."notification_entity_type" AS ENUM('order', 'order_line', 'withdrawal_renter', 'withdrawal_vendor');--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "entity_type" "notification_entity_type";--> statement-breakpoint
ALTER TABLE "notification" ADD COLUMN "entity_id" text;