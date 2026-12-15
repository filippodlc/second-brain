CREATE TYPE "public"."acl_effect" AS ENUM('allow', 'deny');--> statement-breakpoint
CREATE TYPE "public"."concept_status" AS ENUM('draft', 'stable', 'deprecated');--> statement-breakpoint
CREATE TYPE "public"."document_status" AS ENUM('queued', 'processing', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."org_role" AS ENUM('owner', 'admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."permission_level" AS ENUM('read', 'write', 'admin');--> statement-breakpoint
CREATE TYPE "public"."principal_type" AS ENUM('user', 'group');--> statement-breakpoint
CREATE TYPE "public"."resource_type" AS ENUM('space', 'folder', 'document');--> statement-breakpoint
CREATE TYPE "public"."source_kind" AS ENUM('document', 'note');--> statement-breakpoint
CREATE TYPE "public"."space_visibility" AS ENUM('private', 'organization');--> statement-breakpoint
CREATE TYPE "public"."verification_status" AS ENUM('unverified', 'machine_confirmed', 'in_review', 'rejected', 'human_reviewed');--> statement-breakpoint
CREATE TABLE "acl_entry" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"principal_type" "principal_type" NOT NULL,
	"user_id" uuid,
	"group_id" uuid,
	"resource_type" "resource_type" NOT NULL,
	"space_id" uuid,
	"folder_id" uuid,
	"document_id" uuid,
	"permission" "permission_level" NOT NULL,
	"effect" "acl_effect" DEFAULT 'allow' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "acl_entry_uq" UNIQUE NULLS NOT DISTINCT("user_id","group_id","space_id","folder_id","document_id","permission","effect"),
	CONSTRAINT "acl_entry_principal" CHECK (("acl_entry"."principal_type" = 'user' and "acl_entry"."user_id" is not null and "acl_entry"."group_id" is null)
        or ("acl_entry"."principal_type" = 'group' and "acl_entry"."group_id" is not null and "acl_entry"."user_id" is null)),
	CONSTRAINT "acl_entry_resource" CHECK (("acl_entry"."resource_type" = 'space' and "acl_entry"."space_id" is not null and "acl_entry"."folder_id" is null and "acl_entry"."document_id" is null)
        or ("acl_entry"."resource_type" = 'folder' and "acl_entry"."folder_id" is not null and "acl_entry"."space_id" is null and "acl_entry"."document_id" is null)
        or ("acl_entry"."resource_type" = 'document' and "acl_entry"."document_id" is not null and "acl_entry"."space_id" is null and "acl_entry"."folder_id" is null))
);
--> statement-breakpoint
CREATE TABLE "app_user" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"email" text NOT NULL,
	"display_name" text NOT NULL,
	"role" "org_role" DEFAULT 'member' NOT NULL,
	"external_id" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_user_org_id_uq" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" uuid,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chunk" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"heading_path" text[] DEFAULT '{}'::text[] NOT NULL,
	"content" text NOT NULL,
	"locator" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('italian', content)) STORED NOT NULL,
	"embedding" vector(1024),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chunk_document_ordinal_uq" UNIQUE("document_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "concept" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"folder_id" uuid,
	"path" text NOT NULL,
	"type" text NOT NULL,
	"title" text,
	"status" "concept_status" DEFAULT 'draft' NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"human_edited" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "concept_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "concept_space_path_uq" UNIQUE("space_id","path"),
	CONSTRAINT "concept_path_md" CHECK ("concept"."path" like '%.md' and "concept"."path" not like '/%')
);
--> statement-breakpoint
CREATE TABLE "concept_link" (
	"org_id" uuid NOT NULL,
	"from_concept_id" uuid NOT NULL,
	"target" text NOT NULL,
	"to_concept_id" uuid,
	CONSTRAINT "concept_link_from_concept_id_target_pk" PRIMARY KEY("from_concept_id","target")
);
--> statement-breakpoint
CREATE TABLE "concept_source" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"concept_version" integer NOT NULL,
	"source_key" text NOT NULL,
	"kind" "source_kind" DEFAULT 'document' NOT NULL,
	"document_id" uuid,
	"document_hash" text,
	"note_text" text,
	"note_author_id" uuid,
	"locator" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verification_status" "verification_status" DEFAULT 'unverified' NOT NULL,
	"verified_by" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "concept_source_key_uq" UNIQUE("concept_id","concept_version","source_key"),
	CONSTRAINT "concept_source_kind" CHECK (("concept_source"."kind" = 'document' and "concept_source"."document_id" is not null and "concept_source"."document_hash" is not null)
        or ("concept_source"."kind" = 'note' and "concept_source"."note_text" is not null and "concept_source"."note_author_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "concept_version" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"concept_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"frontmatter" jsonb NOT NULL,
	"body" text NOT NULL,
	"generated_by" text NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"prompt_version" text,
	"change_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "concept_version_uq" UNIQUE("concept_id","version"),
	CONSTRAINT "concept_version_org_uq" UNIQUE("org_id","concept_id","version"),
	CONSTRAINT "concept_version_positive" CHECK ("concept_version"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "document" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"folder_id" uuid,
	"name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content_hash" text NOT NULL,
	"storage_key" text NOT NULL,
	"status" "document_status" DEFAULT 'queued' NOT NULL,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "document_org_space_id_uq" UNIQUE("org_id","space_id","id")
);
--> statement-breakpoint
CREATE TABLE "effective_read" (
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	CONSTRAINT "effective_read_user_id_document_id_pk" PRIMARY KEY("user_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "folder" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"space_id" uuid NOT NULL,
	"parent_id" uuid,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "folder_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "folder_org_space_id_uq" UNIQUE("org_id","space_id","id"),
	CONSTRAINT "folder_sibling_name_uq" UNIQUE NULLS NOT DISTINCT("space_id","parent_id","name"),
	CONSTRAINT "folder_not_own_parent" CHECK ("folder"."parent_id" is null or "folder"."parent_id" <> "folder"."id")
);
--> statement-breakpoint
CREATE TABLE "group_member" (
	"org_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "group_member_group_id_user_id_pk" PRIMARY KEY("group_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"plan" text DEFAULT 'free' NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "space" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"visibility" "space_visibility" DEFAULT 'private' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "space_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "space_org_slug_uq" UNIQUE("org_id","slug")
);
--> statement-breakpoint
CREATE TABLE "user_group" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_group_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "user_group_org_name_uq" UNIQUE("org_id","name")
);
--> statement-breakpoint
ALTER TABLE "acl_entry" ADD CONSTRAINT "acl_entry_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_entry" ADD CONSTRAINT "acl_entry_org_id_group_id_user_group_org_id_id_fk" FOREIGN KEY ("org_id","group_id") REFERENCES "public"."user_group"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_entry" ADD CONSTRAINT "acl_entry_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_entry" ADD CONSTRAINT "acl_entry_org_id_folder_id_folder_org_id_id_fk" FOREIGN KEY ("org_id","folder_id") REFERENCES "public"."folder"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acl_entry" ADD CONSTRAINT "acl_entry_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_user" ADD CONSTRAINT "app_user_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunk" ADD CONSTRAINT "chunk_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept" ADD CONSTRAINT "concept_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept" ADD CONSTRAINT "concept_folder_fk" FOREIGN KEY ("org_id","space_id","folder_id") REFERENCES "public"."folder"("org_id","space_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_link" ADD CONSTRAINT "concept_link_org_id_from_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","from_concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_link" ADD CONSTRAINT "concept_link_org_id_to_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","to_concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE set null (to_concept_id) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_source" ADD CONSTRAINT "concept_source_org_id_concept_id_concept_version_concept_version_org_id_concept_id_version_fk" FOREIGN KEY ("org_id","concept_id","concept_version") REFERENCES "public"."concept_version"("org_id","concept_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_source" ADD CONSTRAINT "concept_source_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_source" ADD CONSTRAINT "concept_source_org_id_note_author_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","note_author_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "concept_version" ADD CONSTRAINT "concept_version_org_id_concept_id_concept_org_id_id_fk" FOREIGN KEY ("org_id","concept_id") REFERENCES "public"."concept"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_folder_fk" FOREIGN KEY ("org_id","space_id","folder_id") REFERENCES "public"."folder"("org_id","space_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document" ADD CONSTRAINT "document_org_id_created_by_app_user_org_id_id_fk" FOREIGN KEY ("org_id","created_by") REFERENCES "public"."app_user"("org_id","id") ON DELETE set null (created_by) ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "effective_read" ADD CONSTRAINT "effective_read_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "effective_read" ADD CONSTRAINT "effective_read_org_id_document_id_document_org_id_id_fk" FOREIGN KEY ("org_id","document_id") REFERENCES "public"."document"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_org_id_space_id_space_org_id_id_fk" FOREIGN KEY ("org_id","space_id") REFERENCES "public"."space"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folder" ADD CONSTRAINT "folder_parent_fk" FOREIGN KEY ("org_id","space_id","parent_id") REFERENCES "public"."folder"("org_id","space_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_member" ADD CONSTRAINT "group_member_org_id_group_id_user_group_org_id_id_fk" FOREIGN KEY ("org_id","group_id") REFERENCES "public"."user_group"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_member" ADD CONSTRAINT "group_member_org_id_user_id_app_user_org_id_id_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."app_user"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "space" ADD CONSTRAINT "space_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_group" ADD CONSTRAINT "user_group_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "acl_entry_org_idx" ON "acl_entry" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "app_user_org_email_uq" ON "app_user" USING btree ("org_id",lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "app_user_org_external_uq" ON "app_user" USING btree ("org_id","external_id");--> statement-breakpoint
CREATE INDEX "audit_log_org_time_idx" ON "audit_log" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "chunk_tsv_idx" ON "chunk" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "chunk_embedding_idx" ON "chunk" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "concept_link_to_idx" ON "concept_link" USING btree ("to_concept_id");--> statement-breakpoint
CREATE INDEX "concept_source_document_idx" ON "concept_source" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "document_space_folder_idx" ON "document" USING btree ("space_id","folder_id");--> statement-breakpoint
CREATE INDEX "document_status_idx" ON "document" USING btree ("org_id","status");--> statement-breakpoint
CREATE INDEX "effective_read_document_idx" ON "effective_read" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "folder_parent_idx" ON "folder" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "group_member_user_idx" ON "group_member" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_group_org_external_uq" ON "user_group" USING btree ("org_id","external_id");