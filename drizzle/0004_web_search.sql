CREATE TYPE "public"."page_outcome" AS ENUM('ok', 'no_recipe');--> statement-breakpoint
ALTER TYPE "public"."recipe_source" ADD VALUE 'web';--> statement-breakpoint
CREATE TABLE "recipe_page_cache" (
	"url" text PRIMARY KEY NOT NULL,
	"outcome" "page_outcome" NOT NULL,
	"recipe" jsonb,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_usage" (
	"month" text PRIMARY KEY NOT NULL,
	"credits" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "suggest_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"inputs_hash" text NOT NULL,
	"lists" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recipes" ADD COLUMN "source_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_source_key_idx" ON "recipes" USING btree ("source_key");