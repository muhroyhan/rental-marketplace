CREATE TYPE "public"."shipment_provider" AS ENUM('biteship', 'mock');--> statement-breakpoint
CREATE TYPE "public"."shipment_status" AS ENUM('requested', 'picked_up', 'in_transit', 'on_hold', 'delivered', 'failed', 'cancelled', 'returning', 'returned', 'disposed');--> statement-breakpoint
CREATE TABLE "shipment" (
	"id" text PRIMARY KEY NOT NULL,
	"order_line_id" text NOT NULL,
	"provider" "shipment_provider" NOT NULL,
	"provider_reference" text NOT NULL,
	"fleet_id" text NOT NULL,
	"status" "shipment_status" DEFAULT 'requested' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shipment_status_history" (
	"id" text PRIMARY KEY NOT NULL,
	"shipment_id" text NOT NULL,
	"from_status" "shipment_status",
	"to_status" "shipment_status" NOT NULL,
	"raw_provider_status" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shipment" ADD CONSTRAINT "shipment_order_line_id_order_line_id_fk" FOREIGN KEY ("order_line_id") REFERENCES "public"."order_line"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shipment_status_history" ADD CONSTRAINT "shipment_status_history_shipment_id_shipment_id_fk" FOREIGN KEY ("shipment_id") REFERENCES "public"."shipment"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shipment_provider_reference_unique" ON "shipment" USING btree ("provider","provider_reference");--> statement-breakpoint
CREATE INDEX "shipment_order_line_idx" ON "shipment" USING btree ("order_line_id");--> statement-breakpoint
CREATE INDEX "shipment_status_history_shipment_idx" ON "shipment_status_history" USING btree ("shipment_id");