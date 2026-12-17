-- Eseguito solo alla prima creazione del volume del database.
-- sb_app è il ruolo applicativo soggetto alla row-level security (la migrazione 0002 lo crea se manca);
-- sb_app_login è il ruolo di login usato da API, worker e script di prova.
CREATE ROLE sb_app NOLOGIN;
CREATE ROLE sb_app_login LOGIN PASSWORD 'sb_app' IN ROLE sb_app;
