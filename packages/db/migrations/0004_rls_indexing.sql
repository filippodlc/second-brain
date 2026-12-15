-- Row-level security e permessi del ruolo applicativo per le tabelle dell'indicizzazione.
-- Come in 0002_rls: ogni riga è visibile solo nella transazione dell'organizzazione impostata da withOrg.
-- model_call è un registro: il ruolo applicativo può solo inserire e leggere.

ALTER TABLE "concept_proposal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept_proposal" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept_proposal"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept_proposal" TO sb_app;--> statement-breakpoint
ALTER TABLE "summary_node" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "summary_node" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "summary_node"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "summary_node" TO sb_app;--> statement-breakpoint
ALTER TABLE "summary_node_document" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "summary_node_document" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "summary_node_document"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "summary_node_document" TO sb_app;--> statement-breakpoint
ALTER TABLE "model_route" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "model_route" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "model_route"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "model_route" TO sb_app;--> statement-breakpoint
ALTER TABLE "model_call" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "model_call" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "model_call"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT ON "model_call" TO sb_app;--> statement-breakpoint
GRANT USAGE ON SEQUENCE "model_call_id_seq" TO sb_app;
