import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.ts";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createDb(connectionString: string, options: Omit<pg.PoolConfig, "connectionString"> = {}) {
  const pool = new pg.Pool({ connectionString, ...options });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Esegue `fn` in una transazione legata a un'organizzazione: la row-level security
 * mostra e accetta solo righe con questo org_id. Ogni accesso ai dati di un tenant passa da qui.
 */
export async function withOrg<T>(db: Db, orgId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(orgId)) throw new Error(`org_id non valido: ${orgId}`);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}

/** org_id impostato da withOrg nella transazione corrente. */
export async function currentOrgId(tx: Tx): Promise<string> {
  const res = await tx.execute<{ org_id: string | null }>(
    sql`select nullif(current_setting('app.org_id', true), '') as org_id`,
  );
  const orgId = res.rows[0]?.org_id;
  if (!orgId) throw new Error("nessuna organizzazione impostata: usare withOrg");
  return orgId;
}
