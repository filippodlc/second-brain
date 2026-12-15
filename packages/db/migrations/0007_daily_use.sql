CREATE TYPE "public"."chat_role" AS ENUM('user', 'assistant');--> statement-breakpoint
CREATE TYPE "public"."correction_source" AS ENUM('document', 'note', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."correction_status" AS ENUM('pending', 'in_review', 'published', 'rejected', 'superseded');--> statement-breakpoint
CREATE TABLE "answer_test_case" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"question" text NOT NULL,
	"reference" text NOT NULL,
	"concept_id" uuid,
	"correction_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_test_case_correction_uq" UNIQUE("correction_id")
);
--> statement-breakpoint
CREATE TABLE "change_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"concept_id" uuid,
	"concept_path" text,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chat_message" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" "chat_role" NOT NULL,
	"content" text NOT NULL,
	"search_query" text,
	"found" boolean,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"concept_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"routing" jsonb,
	"model" text,
	"feedback" text,
	"feedback_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_message_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "chat_message_feedback" CHECK ("chat_message"."feedback" is null or "chat_message"."feedback" in ('up', 'down'))
);
--> statement-breakpoint
CREATE TABLE "concept_correction" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"base_version" integer NOT NULL,
	"proposed_by" uuid NOT NULL,
	"message_id" uuid,
	"comment" text NOT NULL,
	"source_type" "correction_source" NOT NULL,
	"source_document_id" uuid,
	"frontmatter" jsonb NOT NULL,
	"body" text NOT NULL,
	"sources" jsonb NOT NULL,
	"conflicts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "correction_status" DEFAULT 'pending' NOT NULL,
	"generated_by" text NOT NULL,
	"published_version" integer,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "concept_correction_org_id_uq" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "conversation" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"space_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_org_id_uq" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "notification" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"resource_type" text,
	"resource_id" uuid,
	"space_id" uuid,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "space_follow" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_follow_user_id_space_id_pk" PRIMARY KEY("user_id","space_id")
);
--> statement-breakpoint
ALTER TABLE "concept" ADD COLUMN "stale_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "answer_test_case" ADD CONSTRAINT "answer_test_case_org_id_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE set null (concept_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "answer_test_case" ADD CONSTRAINT "answer_test_case_org_id_correction_id_concept_correction_org_id_id_fk" FOREIGN KEY ("org_id","correction_id") REFERENCES "public"."concept_correction"("org_id","id") ON DELETE set null (correction_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change_log" ADD CONSTRAINT "change_log_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change_log" ADD CONSTRAINT "change_log_org_id_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE set null (concept_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_org_id_conversation_id_conversation_org_id_id_fk" FOREIGN KEY ("org_id","conversation_id") REFERENCES "public"."conversation"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_correction" ADD CONSTRAINT "concept_correction_org_id_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_correction" ADD CONSTRAINT "concept_correction_org_id_proposed_by_app_user_org_id_id_fk" FOREIGN KEY ("org_id","proposed_by") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_correction" ADD CONSTRAINT "concept_correction_org_id_decided_by_app_user_org_id_id_fk" FOREIGN KEY ("org_id","decided_by") REFERENCES "public"."app_user"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_correction" ADD CONSTRAINT "concept_correction_org_id_message_id_chat_message_org_id_id_fk" FOREIGN KEY ("org_id","message_id") REFERENCES "public"."chat_message"("org_id","id") ON DELETE set null (message_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_correction" ADD CONSTRAINT "concept_correction_org_id_source_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","source_document_id") REFERENCES "public"."document"("org_id","id") ON DELETE set null (source_document_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_follow" ADD CONSTRAINT "space_follow_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space_follow" ADD CONSTRAINT "space_follow_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "change_log_space_time_idx" ON "change_log" USING btree ("space_id","created_at");--> statement-breakpoint
CREATE INDEX "chat_message_conversation_idx" ON "chat_message" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "concept_correction_concept_idx" ON "concept_correction" USING btree ("concept_id","status");--> statement-breakpoint
CREATE INDEX "concept_correction_status_idx" ON "concept_correction" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "conversation_user_idx" ON "conversation" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "notification_user_idx" ON "notification" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "space_follow_space_idx" ON "space_follow" USING btree ("space_id");