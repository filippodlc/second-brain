-- Row-level security e permessi del ruolo applicativo per il fact checking (come in 0002_rls e 0004_rls_indexing).

ALTER TABLE "claim_check" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "claim_check" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "claim_check"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "claim_check" TO sb_app;
