CREATE TYPE "public"."proposal_status" AS ENUM('pending', 'accepted', 'rejected');--> statement-breakpoint
CREATE TABLE "concept_proposal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"base_version" integer NOT NULL,
	"frontmatter" jsonb NOT NULL,
	"body" text NOT NULL,
	"sources" jsonb NOT NULL,
	"generated_by" text NOT NULL,
	"prompt_version" text,
	"document_id" uuid,
	"reason" text NOT NULL,
	"status" "proposal_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_call" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"task" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"input_tokens" integer NOT NULL,
	"output_tokens" integer NOT NULL,
	"cost_usd" numeric(14, 8) NOT NULL,
	"duration_ms" integer NOT NULL,
	"ok" boolean NOT NULL,
	"error" text,
	"subject" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_route" (
	"org_id" uuid NOT NULL,
	"task" text NOT NULL,
	"route" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_route_org_id_task_pk" PRIMARY KEY("org_id","task")
);
--> statement-breakpoint
CREATE TABLE "summary_node" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"folder_id" uuid,
	"audience_key" text NOT NULL,
	"overview" text NOT NULL,
	"body" text NOT NULL,
	"input_hash" text NOT NULL,
	"prompt_version" text NOT NULL,
	"generated_by" text NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "summary_node_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "summary_node_audience_uq" UNIQUE NULLS NOT DISTINCT("space_id","folder_id","audience_key")
);
--> statement-breakpoint
CREATE TABLE "summary_node_document" (
	"org_id" uuid NOT NULL,
	"node_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	CONSTRAINT "summary_node_document_node_id_document_id_pk" PRIMARY KEY("node_id","document_id")
);
--> statement-breakpoint
DROP INDEX "chunk_embedding_idx";--> statement-breakpoint
ALTER TABLE "chunk" ALTER COLUMN "embedding" SET DATA TYPE vector;--> statement-breakpoint
ALTER TABLE "chunk" ADD COLUMN "content_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "chunk" ALTER COLUMN "content_hash" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "chunk" ADD COLUMN "embedding_model" text;--> statement-breakpoint
ALTER TABLE "chunk" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "chunk" ADD COLUMN "summary_key" text;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "indexed_hash" text;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "pipeline_version" text;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "indexed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "concept_proposal" ADD CONSTRAINT "concept_proposal_org_id_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_proposal" ADD CONSTRAINT "concept_proposal_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE set null (document_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_call" ADD CONSTRAINT "model_call_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_route" ADD CONSTRAINT "model_route_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summary_node" ADD CONSTRAINT "summary_node_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summary_node" ADD CONSTRAINT "summary_node_folder_fk" FOREIGN KEY ("org_id","space_id","folder_id") REFERENCES "public"."folder"("org_id","space_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summary_node_document" ADD CONSTRAINT "summary_node_document_org_id_node_id_summary_node_org_id_id_fk" FOREIGN KEY ("org_id","node_id") REFERENCES "public"."summary_node"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summary_node_document" ADD CONSTRAINT "summary_node_document_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "concept_proposal_concept_idx" ON "concept_proposal" USING btree ("concept_id","status");--> statement-breakpoint
CREATE INDEX "model_call_org_time_idx" ON "model_call" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "summary_node_document_doc_idx" ON "summary_node_document" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "chunk_content_hash_idx" ON "chunk" USING btree ("document_id","content_hash");--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_name_uq" UNIQUE NULLS NOT DISTINCT("space_id","folder_id","name");