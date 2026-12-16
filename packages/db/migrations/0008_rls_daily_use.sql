-- Row-level security e permessi del ruolo applicativo per chat, correzioni, notifiche e log.md
-- (come in 0002_rls). change_log è un registro: il ruolo applicativo può solo inserire e leggere.

ALTER TABLE "conversation" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversation" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversation"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "conversation" TO sb_app;--> statement-breakpoint
ALTER TABLE "chat_message" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "chat_message" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "chat_message"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "chat_message" TO sb_app;--> statement-breakpoint
ALTER TABLE "concept_correction" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "concept_correction" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "concept_correction"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "concept_correction" TO sb_app;--> statement-breakpoint
ALTER TABLE "space_follow" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "space_follow" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "space_follow"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "space_follow" TO sb_app;--> statement-breakpoint
ALTER TABLE "notification" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notification" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "notification"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "notification" TO sb_app;--> statement-breakpoint
ALTER TABLE "change_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "change_log" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "change_log"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT ON "change_log" TO sb_app;--> statement-breakpoint
GRANT USAGE ON SEQUENCE "change_log_id_seq" TO sb_app;--> statement-breakpoint
ALTER TABLE "answer_test_case" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "answer_test_case" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "answer_test_case"
  USING ("org_id" = app_current_org()) WITH CHECK ("org_id" = app_current_org());--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "answer_test_case" TO sb_app;--> statement-breakpoint

-- Aggiornamenti in tempo reale: a ogni nuova notifica il trigger avvisa sul canale sb_notification.
-- Il messaggio contiene solo organizzazione e utente, mai il testo: chi ascolta rilegge la notifica con
-- withOrg, quindi passando dalla row-level security.
CREATE FUNCTION sb_notify_notification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('sb_notification', json_build_object('orgId', NEW.org_id, 'userId', NEW.user_id)::text);
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER notification_notify AFTER INSERT ON "notification"
  FOR EACH ROW EXECUTE FUNCTION sb_notify_notification();
--> statement-breakpoint

-- Elenco degli id delle organizzazioni per i job pianificati (revisione dei concept scaduti), che devono
-- passare da tutte le organizzazioni senza poter leggere la tabella organization fuori da withOrg.
-- Contiene solo gli id; un trigger lo tiene allineato. Il backfill toglie FORCE per un attimo, così il
-- proprietario della tabella (che esegue le migrazioni) legge le organizzazioni esistenti.
CREATE TABLE "org_directory" (
  "org_id" uuid PRIMARY KEY REFERENCES "organization"("id") ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE "organization" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
INSERT INTO "org_directory" ("org_id") SELECT "id" FROM "organization";--> statement-breakpoint
ALTER TABLE "organization" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE FUNCTION sb_register_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO org_directory (org_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER organization_register AFTER INSERT ON "organization"
  FOR EACH ROW EXECUTE FUNCTION sb_register_org();--> statement-breakpoint
GRANT SELECT, INSERT ON "org_directory" TO sb_app;
