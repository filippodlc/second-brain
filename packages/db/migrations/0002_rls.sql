-- Row-level security per tenant e ruolo applicativo.
--
-- Ogni transazione dell'applicazione imposta app.org_id (vedi withOrg in src/client.ts).
-- Senza app.org_id una sessione non vede e non scrive nessuna riga.
-- FORCE fa valere le policy anche per il proprietario delle tabelle; solo i superuser e i ruoli
-- con BYPASSRLS le ignorano, quindi API e worker devono collegarsi con un ruolo membro di sb_app.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sb_app') THEN
    CREATE ROLE sb_app NOLOGIN;
  END IF;
END
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_current_org() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.org_id', true), '')::uuid $$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO sb_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_current_org() TO sb_app;--> statement-breakpoint
ALTER TABLE "organization" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organization" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "organization"
  USING ("id" = app_current_org()) WITH CHECK ("id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "organization" TO sb_app;--> statement-breakpoint
ALTER TABLE "app_user" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app_user" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "app_user"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "app_user" TO sb_app;--> statement-breakpoint
ALTER TABLE "user_group" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "user_group" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "user_group"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "user_group" TO sb_app;--> statement-breakpoint
ALTER TABLE "group_member" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "group_member" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "group_member"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "group_member" TO sb_app;--> statement-breakpoint
ALTER TABLE "space" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "space" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "space"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "space" TO sb_app;--> statement-breakpoint
ALTER TABLE "folder" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "folder" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "folder"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "folder" TO sb_app;--> statement-breakpoint
ALTER TABLE "document" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "document" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "document"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "document" TO sb_app;--> statement-breakpoint
ALTER TABLE "chunk" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chunk" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chunk"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "chunk" TO sb_app;--> statement-breakpoint
ALTER TABLE "concept" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept" TO sb_app;--> statement-breakpoint
ALTER TABLE "concept_version" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept_version" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept_version"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept_version" TO sb_app;--> statement-breakpoint
ALTER TABLE "concept_source" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept_source" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept_source"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept_source" TO sb_app;--> statement-breakpoint
ALTER TABLE "concept_link" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept_link" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept_link"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept_link" TO sb_app;--> statement-breakpoint
ALTER TABLE "acl_entry" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "acl_entry" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "acl_entry"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "acl_entry" TO sb_app;--> statement-breakpoint
ALTER TABLE "effective_read" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "effective_read" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "effective_read"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "effective_read" TO sb_app;--> statement-breakpoint
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "audit_log"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT ON "audit_log" TO sb_app;--> statement-breakpoint
GRANT USAGE ON SEQUENCE "audit_log_id_seq" TO sb_app;
