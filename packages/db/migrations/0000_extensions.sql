-- Estensioni richieste: pgvector per gli embedding, pgcrypto per gen_random_uuid su versioni vecchie.
CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;
