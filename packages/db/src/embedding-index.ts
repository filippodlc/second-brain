import { sql, type SQL } from "drizzle-orm";
import pg from "pg";
import { chunk } from "./schema.ts";

function assertDims(dims: number) {
  // HNSW di pgvector indicizza fino a 2000 dimensioni per il tipo vector
  if (!Number.isInteger(dims) || dims < 1 || dims > 2000) throw new Error(`dimensioni degli embedding non valide: ${dims}`);
}

export const embeddingIndexName = (dims: number) => `chunk_embedding_${dims}_idx`;

/**
 * Crea, se manca, l'indice HNSW per gli embedding di queste dimensioni: un indice parziale su
 * (embedding::vector(N)), valido per le righe con N dimensioni. Va eseguito con il proprietario dello schema,
 * dopo le migrazioni e prima di indicizzare con un nuovo modello di embedding.
 */
export async function ensureEmbeddingIndex(connectionString: string, dims: number): Promise<void> {
  assertDims(dims);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(
      `CREATE INDEX IF NOT EXISTS ${embeddingIndexName(dims)} ON chunk
         USING hnsw ((embedding::vector(${dims})) vector_cosine_ops)
         WHERE vector_dims(embedding) = ${dims}`,
    );
  } finally {
    await client.end();
  }
}

/**
 * Distanza coseno tra gli embedding dei chunk e un vettore, scritta come l'espressione dell'indice parziale
 * così PostgreSQL lo usa. Va combinata con embeddingFilter(dims) nel where.
 */
export function embeddingDistance(dims: number, query: readonly number[]): SQL {
  assertDims(dims);
  if (query.length !== dims) throw new Error(`il vettore di ricerca ha ${query.length} dimensioni invece di ${dims}`);
  return sql`(${chunk.embedding}::vector(${sql.raw(String(dims))})) <=> ${`[${query.join(",")}]`}::vector(${sql.raw(String(dims))})`;
}

export function embeddingFilter(dims: number): SQL {
  assertDims(dims);
  return sql`vector_dims(${chunk.embedding}) = ${sql.raw(String(dims))}`;
}
