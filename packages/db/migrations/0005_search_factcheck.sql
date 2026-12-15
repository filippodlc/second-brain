CREATE TABLE "claim_check" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"concept_version" integer NOT NULL,
	"claim_index" integer NOT NULL,
	"claim" text NOT NULL,
	"source_key" text NOT NULL,
	"outcome" "verification_status" NOT NULL,
	"reason" text NOT NULL,
	"signals" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence" text,
	"checked_by" text NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "claim_check_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "claim_check_claim_uq" UNIQUE("concept_id","concept_version","claim_index","source_key")
);
--> statement-breakpoint
ALTER TABLE "concept_version" ADD COLUMN "tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('italian', coalesce(frontmatter->>'title', '') || ' ' || coalesce(frontmatter->>'description', '') || ' ' || body)) STORED NOT NULL;--> statement-breakpoint
ALTER TABLE "concept_version" ADD COLUMN "embedding" vector;--> statement-breakpoint
ALTER TABLE "concept_version" ADD COLUMN "embedding_model" text;--> statement-breakpoint
ALTER TABLE "claim_check" ADD CONSTRAINT "claim_check_org_id_concept_id_concept_version_concept_version_org_id_concept_id_version_fk" FOREIGN KEY ("org_id","concept_id","concept_version") REFERENCES "public"."concept_version"("org_id","concept_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_check" ADD CONSTRAINT "claim_check_org_id_reviewed_by_app_user_org_id_id_fk" FOREIGN KEY ("org_id","reviewed_by") REFERENCES "public"."app_user"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "claim_check_outcome_idx" ON "claim_check" USING btree ("org_id","outcome");--> statement-breakpoint
CREATE INDEX "concept_version_tsv_idx" ON "concept_version" USING gin ("tsv");