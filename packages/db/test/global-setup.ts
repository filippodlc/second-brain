import pg from "pg";
import type { TestProject } from "vitest/node";
import { ensureEmbeddingIndex } from "../src/embedding-index.ts";
import { runMigrations } from "../src/migrate.ts";

/**
 * Crea un database di test vuoto, applica le migrazioni e un ruolo di login membro di sb_app.
 * TEST_DATABASE_URL deve puntare a un utente che può creare database e ruoli (default: postgres locale).
 */
const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
const DB_NAME = "second_brain_test";
const APP_ROLE = "sb_app_test";
const APP_PASSWORD = "sb_app_test";

declare module "vitest" {
  export interface ProvidedContext {
    ownerUrl: string;
    appUrl: string;
  }
}

function withDatabase(url: string, database: string, user?: { name: string; password: string }) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user.name;
    u.password = user.password;
  }
  return u.toString();
}

export default async function setup(project: TestProject) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();

  const ownerUrl = withDatabase(ADMIN_URL, DB_NAME);
  await runMigrations(ownerUrl);
  // stesse dimensioni di TEST_EMBEDDING_DIMENSIONS in helpers.ts
  await ensureEmbeddingIndex(ownerUrl, 16);

  const owner = new pg.Client({ connectionString: ownerUrl });
  await owner.connect();
  await owner.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' IN ROLE sb_app;
      END IF;
    END $$;`);
  await owner.end();

  project.provide("ownerUrl", ownerUrl);
  project.provide("appUrl", withDatabase(ADMIN_URL, DB_NAME, { name: APP_ROLE, password: APP_PASSWORD }));
}
