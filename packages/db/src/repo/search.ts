import { sql, type SQL } from "drizzle-orm";
import type { OkfFrontmatter, SbLocator } from "@sb/shared";
import type { Tx } from "../client.ts";
import { embeddingDistance, embeddingFilter } from "../embedding-index.ts";

/**
 * Ricerca filtrata per permessi. Il filtro su effective_read sta nella stessa query della ricerca, quindi
 * un passaggio che l'utente non può aprire non esce mai dal database: non arriva né al ranking né al modello.
 * Le due liste (full-text e vettoriale) si fondono fuori, in @sb/answering.
 */

export interface SearchScope {
  userId: string;
  /** Limita la ricerca a questi space. */
  spaceIds?: readonly string[];
}

export interface ChunkHit {
  kind: "chunk";
  chunkId: string;
  documentId: string;
  documentName: string;
  spaceId: string;
  folderId: string | null;
  ordinal: number;
  headingPath: string[];
  content: string;
  locator: SbLocator;
  /** ts_rank_cd per il full-text, similarità coseno (1 - distanza) per il vettoriale. */
  score: number;
}

export interface ConceptHit {
  kind: "concept";
  conceptId: string;
  version: number;
  spaceId: string;
  folderId: string | null;
  path: string;
  type: string;
  title: string | null;
  description: string | null;
  status: string;
  body: string;
  /** Il frontmatter ha un timbro verified successivo alla generazione. */
  verified: boolean;
  score: number;
}

function spaceFilter(column: SQL, scope: SearchScope): SQL {
  if (!scope.spaceIds) return sql`true`;
  if (scope.spaceIds.length === 0) return sql`false`;
  return sql`${column} in (${sql.join(
    scope.spaceIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

/** Query full-text in OR sui lessemi della domanda: una domanda in linguaggio naturale non contiene tutte le parole del passaggio. */
const orQuery = (text: string) => sql`nullif(replace(plainto_tsquery('italian', ${text})::text, ' & ', ' | '), '')::tsquery`;

const chunkReadable = (userId: string) =>
  sql`exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = c.document_id)`;

/**
 * Un concept è visibile se la versione corrente ha almeno una fonte documento e l'utente le legge tutte
 * (stessa regola di listVisibleConcepts).
 */
const conceptVisible = (userId: string) => sql`
  exists (select 1 from concept_source cs
          where cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document')
  and not exists (
    select 1 from concept_source cs
    where cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document'
      and not exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = cs.document_id))`;

type ChunkRow = {
  chunk_id: string;
  document_id: string;
  document_name: string;
  space_id: string;
  folder_id: string | null;
  ordinal: number;
  heading_path: string[];
  content: string;
  locator: SbLocator;
  score: number;
};

const toChunkHit = (r: ChunkRow): ChunkHit => ({
  kind: "chunk",
  chunkId: r.chunk_id,
  documentId: r.document_id,
  documentName: r.document_name,
  spaceId: r.space_id,
  folderId: r.folder_id,
  ordinal: r.ordinal,
  headingPath: r.heading_path,
  content: r.content,
  locator: r.locator,
  score: Number(r.score),
});

const chunkColumns = sql`c.id as chunk_id, c.document_id, d.name as document_name, d.space_id, d.folder_id,
  c.ordinal, c.heading_path, c.content, c.locator`;

export async function searchChunksFullText(tx: Tx, scope: SearchScope, text: string, limit: number): Promise<ChunkHit[]> {
  const res = await tx.execute<ChunkRow>(sql`
    with q as (select ${orQuery(text)} as q)
    select ${chunkColumns}, ts_rank_cd(c.tsv, q.q) as score
    from chunk c
    join document d on d.id = c.document_id
    cross join q
    where q.q is not null and c.tsv @@ q.q
      and d.status = 'ready'
      and ${chunkReadable(scope.userId)}
      and ${spaceFilter(sql`d.space_id`, scope)}
    order by score desc, c.id
    limit ${limit}`);
  return res.rows.map(toChunkHit);
}

let iterativeScan: boolean | undefined;

/**
 * Parametri della ricerca vettoriale per la transazione corrente. Con HNSW il filtro sui permessi si applica
 * durante la scansione dell'indice: ef_search più alto e, da pgvector 0.8, la scansione iterativa evitano
 * di restituire meno risultati del dovuto quando l'utente vede solo una parte dei documenti.
 */
async function tuneVectorScan(tx: Tx, limit: number) {
  if (iterativeScan === undefined) {
    const res = await tx.execute<{ v: string | null }>(sql`select extversion as v from pg_extension where extname = 'vector'`);
    const [major = 0, minor = 0] = (res.rows[0]?.v ?? "0.0").split(".").map(Number);
    iterativeScan = major > 0 || minor >= 8;
  }
  await tx.execute(sql`select set_config('hnsw.ef_search', ${String(Math.max(100, limit * 4))}, true)`);
  if (iterativeScan) await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true)`);
}

export async function searchChunksVector(
  tx: Tx,
  scope: SearchScope,
  vector: readonly number[],
  limit: number,
): Promise<ChunkHit[]> {
  const dims = vector.length;
  await tuneVectorScan(tx, limit);
  const dist = embeddingDistance(dims, vector, sql`c.embedding`);
  const res = await tx.execute<ChunkRow>(sql`
    select * from (
      select ${chunkColumns}, 1 - (${dist}) as score
      from chunk c
      join document d on d.id = c.document_id
      where ${embeddingFilter(dims, sql`c.embedding`)}
        and d.status = 'ready'
        and ${chunkReadable(scope.userId)}
        and ${spaceFilter(sql`d.space_id`, scope)}
      order by ${dist}
      limit ${limit}
    ) x order by score desc`);
  return res.rows.map(toChunkHit);
}

type ConceptRow = {
  concept_id: string;
  version: number;
  space_id: string;
  folder_id: string | null;
  path: string;
  type: string;
  title: string | null;
  status: string;
  frontmatter: OkfFrontmatter;
  body: string;
  generated_at: Date;
  score: number;
};

/** Un timbro verified vale solo se successivo all'ultima generazione (OKF v0.3). */
export function isVerified(frontmatter: OkfFrontmatter): boolean {
  const stamps = frontmatter.verified ? (Array.isArray(frontmatter.verified) ? frontmatter.verified : [frontmatter.verified]) : [];
  const generated = frontmatter.generated ? Date.parse(frontmatter.generated.at) : 0;
  return stamps.some((s) => Date.parse(s.at) >= generated);
}

const toConceptHit = (r: ConceptRow): ConceptHit => ({
  kind: "concept",
  conceptId: r.concept_id,
  version: r.version,
  spaceId: r.space_id,
  folderId: r.folder_id,
  path: r.path,
  type: r.type,
  title: r.title,
  description: r.frontmatter.description ?? null,
  status: r.status,
  body: r.body,
  verified: isVerified(r.frontmatter),
  score: Number(r.score),
});

const conceptColumns = sql`k.id as concept_id, v.version, k.space_id, k.folder_id, k.path, k.type, k.title, k.status,
  v.frontmatter, v.body`;

export interface ConceptSearchOptions {
  /** Solo concept con verifica valida (badge di affidabilità). */
  verifiedOnly?: boolean;
}

const verifiedFilter = (options: ConceptSearchOptions) =>
  options.verifiedOnly ? sql`v.frontmatter ? 'verified'` : sql`true`;

export async function searchConceptsFullText(
  tx: Tx,
  scope: SearchScope,
  text: string,
  limit: number,
  options: ConceptSearchOptions = {},
): Promise<ConceptHit[]> {
  const res = await tx.execute<ConceptRow>(sql`
    with q as (select ${orQuery(text)} as q)
    select ${conceptColumns}, ts_rank_cd(v.tsv, q.q) as score
    from concept k
    join concept_version v on v.concept_id = k.id and v.version = k.current_version
    cross join q
    where q.q is not null and v.tsv @@ q.q
      and k.status <> 'deprecated'
      and ${verifiedFilter(options)}
      and ${conceptVisible(scope.userId)}
      and ${spaceFilter(sql`k.space_id`, scope)}
    order by score desc, k.id
    limit ${limit}`);
  return res.rows.map(toConceptHit).filter((h) => !options.verifiedOnly || h.verified);
}

export async function searchConceptsVector(
  tx: Tx,
  scope: SearchScope,
  vector: readonly number[],
  limit: number,
  options: ConceptSearchOptions = {},
): Promise<ConceptHit[]> {
  const dims = vector.length;
  await tuneVectorScan(tx, limit);
  const dist = embeddingDistance(dims, vector, sql`v.embedding`);
  const res = await tx.execute<ConceptRow>(sql`
    select * from (
      select ${conceptColumns}, 1 - (${dist}) as score
      from concept_version v
      join concept k on k.id = v.concept_id and k.current_version = v.version
      where ${embeddingFilter(dims, sql`v.embedding`)}
        and k.status <> 'deprecated'
        and ${verifiedFilter(options)}
        and ${conceptVisible(scope.userId)}
        and ${spaceFilter(sql`k.space_id`, scope)}
      order by ${dist}
      limit ${limit}
    ) x order by score desc`);
  return res.rows.map(toConceptHit).filter((h) => !options.verifiedOnly || h.verified);
}

/** Percorso nell'albero (nomi delle cartelle dalla radice) per più cartelle insieme. */
export async function folderPaths(tx: Tx, folderIds: readonly string[]): Promise<Map<string, string[]>> {
  const ids = [...new Set(folderIds)];
  if (!ids.length) return new Map();
  const res = await tx.execute<{ start_id: string; name: string; depth: number }>(sql`
    with recursive up(start_id, id, parent_id, name, depth) as (
      select f.id, f.id, f.parent_id, f.name, 0 from folder f
      where f.id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
      union all
      select up.start_id, f.id, f.parent_id, f.name, up.depth + 1 from folder f join up on f.id = up.parent_id
    )
    select start_id, name, depth from up order by start_id, depth desc`);
  const out = new Map<string, string[]>();
  for (const r of res.rows) {
    if (!out.has(r.start_id)) out.set(r.start_id, []);
    out.get(r.start_id)!.push(r.name);
  }
  return out;
}

/** Nomi degli space, per mostrare il contesto dei risultati. */
export async function spaceNames(tx: Tx, spaceIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(spaceIds)];
  if (!ids.length) return new Map();
  const res = await tx.execute<{ id: string; name: string }>(
    sql`select id, name from space where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`,
  );
  return new Map(res.rows.map((r) => [r.id, r.name]));
}

