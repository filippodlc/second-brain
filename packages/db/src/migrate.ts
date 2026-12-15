import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client.ts";
import { ensureEmbeddingIndex } from "./embedding-index.ts";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

/** Applica le migrazioni. Va eseguito con il ruolo proprietario dello schema, non con sb_app. */
export async function runMigrations(connectionString: string): Promise<void> {
  const { db, pool } = createDb(connectionString, { max: 1 });
  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL non impostata");
  await runMigrations(url);
  console.log("migrazioni applicate");
  if (process.env.EMBEDDING_DIMENSIONS) {
    const dims = Number(process.env.EMBEDDING_DIMENSIONS);
    await ensureEmbeddingIndex(url, dims);
    console.log(`indice HNSW per embedding a ${dims} dimensioni pronto`);
  }
}
