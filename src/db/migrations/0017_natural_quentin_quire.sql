CREATE TYPE "public"."withdrawal_actor_kind" AS ENUM('system', 'job', 'admin');--> statement-breakpoint
ALTER TABLE "withdrawal_history" ADD COLUMN "actor_kind" "withdrawal_actor_kind" DEFAULT 'system' NOT NULL;--> statement-breakpoint
ALTER TABLE "withdrawal_history" ADD COLUMN "actor_id" text;--> statement-breakpoint
ALTER TABLE "deposit_settlement" ADD CONSTRAINT "deposit_settlement_decided_by_admin_id_user_id_fk" FOREIGN KEY ("decided_by_admin_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute" ADD CONSTRAINT "dispute_resolved_by_admin_id_user_id_fk" FOREIGN KEY ("resolved_by_admin_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_history" ADD CONSTRAINT "withdrawal_history_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE restrict ON UPDATE no action;