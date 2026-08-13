ALTER TABLE "user" ALTER COLUMN "role" SET DATA TYPE text;--> statement-breakpoint
-- Data migration while "role" is plain text (old enum had no 'user' member, so this must run
-- after the column loosens to text and before it's recast to the new enum below). See
-- docs/decisions/docs-decisions-migrasi-model-vendor-kapabilitas.md §3: "vendor" becomes a
-- capability (store ownership), not a role; existing role='vendor' rows are NOT touched here
-- beyond this rename — their store (if any) is grandfathered under the new model, not gated
-- retroactively by `createStore`'s new `isFullyVerified` check.
UPDATE "user" SET "role" = 'user' WHERE "role" IN ('renter', 'vendor');--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'user'::text;--> statement-breakpoint
DROP TYPE "public"."user_role";--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DEFAULT 'user'::"public"."user_role";--> statement-breakpoint
ALTER TABLE "user" ALTER COLUMN "role" SET DATA TYPE "public"."user_role" USING "role"::"public"."user_role";
