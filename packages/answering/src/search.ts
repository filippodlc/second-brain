import {
  folderPaths,
  searchChunksFullText,
  searchChunksVector,
  searchConceptsFullText,
  searchConceptsVector,
  spaceNames,
  withOrg,
  type ChunkHit,
  type ConceptHit,
  type Db,
} from "@sb/db";
import type { ModelGateway } from "@sb/models";

/** Costante della Reciprocal Rank Fusion: smorza il peso delle prime posizioni di ogni lista. */
export const RRF_K = 60;

export type Hit = ChunkHit | ConceptHit;

export interface FusedResult<T extends Hit = Hit> {
  hit: T;
  /** Punteggio RRF: somma di 1 / (RRF_K + posizione) sulle liste in cui compare. */
  score: number;
  /** Posizione (da 1) nella lista full-text e in quella vettoriale, se presente. */
  ranks: { fullText?: number; vector?: number };
  /** Similarità coseno con la domanda, se il risultato viene dalla ricerca vettoriale. */
  similarity?: number;
}

const keyOf = (h: Hit) => (h.kind === "chunk" ? `chunk:${h.chunkId}` : `concept:${h.conceptId}`);

/**
 * Reciprocal Rank Fusion: unisce classifiche con punteggi non confrontabili (ts_rank e similarità coseno)
 * usando solo le posizioni. Un risultato presente in entrambe le liste sale.
 */
export function fuseRankings<T extends Hit>(lists: { fullText: readonly T[]; vector: readonly T[] }): FusedResult<T>[] {
  const out = new Map<string, FusedResult<T>>();
  const add = (list: readonly T[], which: "fullText" | "vector") =>
    list.forEach((hit, i) => {
      const k = keyOf(hit);
      const r = out.get(k) ?? { hit, score: 0, ranks: {} };
      r.score += 1 / (RRF_K + i + 1);
      r.ranks[which] = i + 1;
      if (which === "vector") r.similarity = hit.score;
      out.set(k, r);
    });
  add(lists.fullText, "fullText");
  add(lists.vector, "vector");
  return [...out.values()].sort((a, b) => b.score - a.score || keyOf(a.hit).localeCompare(keyOf(b.hit)));
}

/**
 * Riordino dopo la fusione. Il predefinito non cambia l'ordine; un reranker (cross-encoder o modello
 * decisionale) si aggiunge qui, e come ogni modello entra solo dopo la suite di valutazione sul recupero.
 */
export type Reranker = <T extends Hit>(query: string, results: FusedResult<T>[]) => Promise<FusedResult<T>[]>;
export const identityReranker: Reranker = async (_q, results) => results;

export interface SearchInput {
  orgId: string;
  userId: string;
  query: string;
  spaceIds?: readonly string[];
  /** Passaggi da restituire (default 8). */
  limit?: number;
  /** Concept da restituire (default 5, 0 per escluderli). */
  conceptLimit?: number;
  /** Solo concept con verifica valida. */
  verifiedOnly?: boolean;
}

export interface SearchResultItem<T extends Hit = Hit> extends FusedResult<T> {
  /** Percorso nell'albero: space e cartelle fino al risultato, per il contesto dei riassunti superiori. */
  path: string[];
}

export interface SearchOutput {
  passages: SearchResultItem<ChunkHit>[];
  concepts: SearchResultItem<ConceptHit>[];
  /** false se la ricerca vettoriale non era disponibile (embedding falliti): si è usato solo il full-text. */
  vector: boolean;
}

/**
 * Ricerca ibrida filtrata per permessi: full-text di PostgreSQL e ricerca vettoriale (pgvector) sui chunk
 * e sui concept, fuse con RRF e riordinate. Ogni query filtra su effective_read al suo interno.
 */
export async function hybridSearch(
  deps: { db: Db; gateway: ModelGateway; reranker?: Reranker },
  input: SearchInput,
): Promise<SearchOutput> {
  const limit = input.limit ?? 8;
  const conceptLimit = input.conceptLimit ?? 5;
  // ogni lista porta più candidati di quanti se ne restituiscono, così la fusione ha materiale
  const pool = Math.max(limit * 3, 20);
  const scope = { userId: input.userId, spaceIds: input.spaceIds };
  const query = input.query.trim();

  let vector: number[] | null = null;
  try {
    vector = (await deps.gateway.embed({ orgId: input.orgId, subject: "search" }, [query])).vectors[0] ?? null;
  } catch (e) {
    console.warn("ricerca: embedding della domanda non disponibile, solo full-text", e instanceof Error ? e.message : e);
  }

  const found = await withOrg(deps.db, input.orgId, async (tx) => {
    // query in sequenza: una transazione usa una sola connessione
    const chunkText = await searchChunksFullText(tx, scope, query, pool);
    const chunkVec = vector ? await searchChunksVector(tx, scope, vector, pool) : [];
    const conceptText = conceptLimit ? await searchConceptsFullText(tx, scope, query, pool, input) : [];
    const conceptVec = conceptLimit && vector ? await searchConceptsVector(tx, scope, vector, pool, input) : [];
    const folders = await folderPaths(tx, [...chunkText, ...chunkVec, ...conceptText, ...conceptVec].flatMap((h) => (h.folderId ? [h.folderId] : [])));
    const spaces = await spaceNames(tx, [...chunkText, ...chunkVec, ...conceptText, ...conceptVec].map((h) => h.spaceId));
    return { chunkText, chunkVec, conceptText, conceptVec, folders, spaces };
  });

  const rerank = deps.reranker ?? identityReranker;
  const withPath = <T extends Hit>(r: FusedResult<T>): SearchResultItem<T> => ({
    ...r,
    path: [found.spaces.get(r.hit.spaceId) ?? "", ...(r.hit.folderId ? (found.folders.get(r.hit.folderId) ?? []) : [])],
  });
  const passages = (await rerank(query, fuseRankings({ fullText: found.chunkText, vector: found.chunkVec }))).slice(0, limit).map(withPath);
  const concepts = (await rerank(query, fuseRankings({ fullText: found.conceptText, vector: found.conceptVec })))
    .slice(0, conceptLimit)
    .map(withPath);
  return { passages, concepts, vector: vector !== null };
}
