-- Row-level security e permessi del ruolo applicativo per i campioni dell'esecuzione shadow (come in 0002_rls).
-- Il ruolo applicativo inserisce i campioni, aggiunge il confronto e cancella quelli scaduti.

ALTER TABLE "model_shadow_sample" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "model_shadow_sample" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "model_shadow_sample"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (comparison), DELETE ON "model_shadow_sample" TO sb_app;
