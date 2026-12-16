CREATE TYPE "public"."folder_origin" AS ENUM('manual', 'auto_split');--> statement-breakpoint
CREATE TABLE "model_shadow_sample" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task" text NOT NULL,
	"subject" text,
	"kind" text NOT NULL,
	"request" jsonb NOT NULL,
	"primary_provider" text NOT NULL,
	"primary_model" text NOT NULL,
	"primary_output" jsonb,
	"primary_ms" integer NOT NULL,
	"primary_cost_usd" numeric(14, 8) NOT NULL,
	"candidate_provider" text NOT NULL,
	"candidate_model" text NOT NULL,
	"candidate_output" jsonb,
	"candidate_error" text,
	"candidate_ms" integer NOT NULL,
	"candidate_cost_usd" numeric(14, 8) NOT NULL,
	"comparison" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_shadow_sample_kind" CHECK ("model_shadow_sample"."kind" in ('text', 'json', 'decision'))
);
--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "indexing_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "indexing_ms" integer;--> statement-breakpoint
ALTER TABLE "folder" ADD COLUMN "origin" "folder_origin" DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "model_call" ADD COLUMN "variant" text DEFAULT 'primary' NOT NULL;--> statement-breakpoint
ALTER TABLE "model_shadow_sample" ADD CONSTRAINT "model_shadow_sample_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_shadow_sample_task_idx" ON "model_shadow_sample" USING btree ("org_id","task","candidate_model","created_at");--> statement-breakpoint
ALTER TABLE "model_call" ADD CONSTRAINT "model_call_variant" CHECK ("model_call"."variant" in ('primary', 'fallback', 'candidate', 'shadow'));