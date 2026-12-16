import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { ask, hybridSearch, verifyConcept, type FactcheckThresholds } from "@sb/answering";
import { embeddingIndexName, refreshEffectiveRead, scaleMetrics, schema, upsertDocumentVersion, withOrg, type Db } from "@sb/db";
import { DEFAULT_CONCEPT_TYPES, defaultExtractors, type FolderSplitOptions } from "@sb/indexing";
import { mapConcurrent, type ModelGateway } from "@sb/models";
import { folderKey, type IndexDocumentJob, type JobQueue, type SplitFolderJob, type SummarizeFolderJob, type VerifyConceptJob } from "@sb/queue";
import { contentHash, documentStorageKey, MemoryStorage } from "@sb/storage";
import { handleIndexDocument, handleSummarizeFolder, PIPELINE_VERSION, type IndexingDeps } from "../indexing.ts";
import { handleSplitFolder } from "../split.ts";
import { scaleQueries, type ScaleDocument } from "./corpus.ts";

export interface ScaleOptions {
  label?: string;
  /** Utenti dell'organizzazione di prova (il 20% nel gruppo commerciale, che legge lo space riservato). */
  users?: number;
  /** Documenti indicizzati in parallelo, come più worker con WORKER_DOCUMENT_CONCURRENCY. */
  workers?: number;
  /** Chiamate parallele ai modelli dentro un job (INDEXING_CONCURRENCY). */
  indexingConcurrency?: number;
  /** Ricerche della prova di carico e utenti contemporanei. */
  queries?: number;
  searchConcurrency?: number;
  /** Domande con risposta (ricerca, smistamento, modello). */
  asks?: number;
  /** Concept da verificare con il fact checking (campione). */
  verify?: number;
  split?: FolderSplitOptions;
  thresholds?: FactcheckThresholds;
  /** Avanzamento, per i lunghi giri con modelli reali. */
  log?: (msg: string) => void;
}

const pct = (xs: readonly number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!);
};
const latency = (xs: readonly number[]) => ({ count: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: pct(xs, 100) });
const seconds = (ms: number) => Math.round(ms / 100) / 10;

/** Coda in memoria: raccoglie i job che in produzione andrebbero a pg-boss, per eseguirli a fasi. */
class PhaseQueue implements JobQueue {
  summarize = new Map<string, SummarizeFolderJob>();
  split = new Map<string, SplitFolderJob>();
  verify: VerifyConceptJob[] = [];
  async indexDocument(_job: IndexDocumentJob) {}
  async summarizeFolder(job: SummarizeFolderJob) {
    this.summarize.set(folderKey(job), job);
  }
  async splitFolder(job: SplitFolderJob) {
    this.split.set(folderKey(job), job);
  }
  async verifyConcept(job: VerifyConceptJob) {
    this.verify.push(job);
  }
}

/**
 * Misure di scala: crea un'organizzazione di prova, carica i documenti (sintetici o reali), li indicizza con
 * la pipeline vera e i modelli configurati, genera gli index.md con le divisioni automatiche delle cartelle
 * grandi, verifica un campione di concept, poi misura ricerca e risposte sotto carico. Riporta tempi,
 * throughput, costi per compito, volumi e dimensioni del database.
 */
export async function runScaleBenchmark(db: Db, gateway: ModelGateway, docs: readonly ScaleDocument[], options: ScaleOptions = {}) {
  const log = options.log ?? (() => {});
  const started = Date.now();
  const label = options.label ?? new Date().toISOString();
  const orgId = randomUUID();
  const userCount = Math.max(2, options.users ?? 50);
  const phases: Record<string, number> = {};
  const storage = new MemoryStorage();

  // --- organizzazione, utenti, space e permessi
  let t = Date.now();
  const users: string[] = [];
  const spaces = new Map<string, string>();
  const folders = new Map<string, string | null>();
  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: `Misure ${label}`, slug: `scala-${orgId.slice(0, 8)}` });
    const [commerciale] = await tx.insert(schema.userGroup).values({ orgId, name: "commerciale" }).returning();
    for (let i = 0; i < userCount; i++) {
      const [u] = await tx
        .insert(schema.appUser)
        .values({ orgId, email: `utente${i}@scala.invalid`, displayName: `Utente ${i}`, role: i === 0 ? "admin" : "member" })
        .returning();
      users.push(u!.id);
      if (i % 5 === 1) await tx.insert(schema.groupMember).values({ orgId, groupId: commerciale!.id, userId: u!.id });
    }
    for (const name of [...new Set(docs.map((d) => d.space))].sort()) {
      const restricted = name === "commerciale";
      const [s] = await tx
        .insert(schema.space)
        .values({ orgId, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), visibility: restricted ? "private" : "organization" })
        .returning();
      spaces.set(name, s!.id);
      if (restricted) {
        await tx.insert(schema.aclEntry).values({ orgId, principalType: "group", groupId: commerciale!.id, resourceType: "space", spaceId: s!.id, permission: "write" });
      }
    }
    for (const d of docs) {
      const spaceId = spaces.get(d.space)!;
      let parent: string | null = null;
      const parts = d.folder.split("/").filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const key = `${spaceId}:${parts.slice(0, i + 1).join("/")}`;
        if (!folders.has(key)) {
          const [f] = await tx.insert(schema.folder).values({ orgId, spaceId, parentId: parent, name: parts[i]! }).returning();
          folders.set(key, f!.id);
        }
        parent = folders.get(key)!;
      }
    }
  });
  phases.setupMs = Date.now() - t;

  // --- caricamento: come POST /v1/documents, un documento nuovo aggiorna subito i permessi effettivi
  t = Date.now();
  const documentIds: string[] = [];
  const uploadMs: number[] = [];
  for (let i = 0; i < docs.length; i += 100) {
    await withOrg(db, orgId, async (tx) => {
      for (const d of docs.slice(i, i + 100)) {
        const one = Date.now();
        const spaceId = spaces.get(d.space)!;
        const folderId = d.folder ? folders.get(`${spaceId}:${d.folder.split("/").filter(Boolean).join("/")}`)! : null;
        const id = randomUUID();
        const hash = contentHash(d.bytes);
        const storageKey = documentStorageKey(orgId, spaceId, id, hash);
        await storage.put(storageKey, d.bytes, d.mimeType);
        await upsertDocumentVersion(tx, { id, spaceId, folderId, name: d.name, mimeType: d.mimeType, sizeBytes: d.bytes.length, contentHash: hash, storageKey, userId: users[0]! });
        documentIds.push(id);
        uploadMs.push(Date.now() - one);
      }
    });
    log(`caricati ${Math.min(i + 100, docs.length)}/${docs.length}`);
  }
  phases.uploadMs = Date.now() - t;

  // --- indicizzazione in parallelo
  const queue = new PhaseQueue();
  const deps: IndexingDeps = {
    db,
    storage,
    gateway,
    extractor: defaultExtractors(),
    queue,
    options: { conceptTypes: [...DEFAULT_CONCEPT_TYPES], concurrency: options.indexingConcurrency ?? 4, split: options.split },
  };
  t = Date.now();
  const indexMs: number[] = [];
  const outcomes: Record<string, number> = {};
  let done = 0;
  let chunks = 0;
  await mapConcurrent(documentIds, options.workers ?? 8, async (documentId) => {
    const one = Date.now();
    try {
      const res = await handleIndexDocument(deps, { orgId, documentId });
      outcomes[res.status] = (outcomes[res.status] ?? 0) + 1;
      if (res.status === "indexed") chunks += res.chunks;
    } catch {
      outcomes.failed = (outcomes.failed ?? 0) + 1;
    }
    indexMs.push(Date.now() - one);
    if (++done % 100 === 0) log(`indicizzati ${done}/${documentIds.length}`);
  });
  phases.indexMs = Date.now() - t;

  // --- index.md e divisione delle cartelle grandi, fino a quando non resta nulla in coda
  t = Date.now();
  let summarizeRuns = 0;
  const splits: Array<Record<string, unknown>> = [];
  for (let round = 0; (queue.summarize.size || queue.split.size) && round < 50; round++) {
    const batch = [...queue.summarize.values()];
    queue.summarize.clear();
    await mapConcurrent(batch, options.workers ?? 8, async (job) => {
      summarizeRuns++;
      await handleSummarizeFolder(deps, job);
    });
    const toSplit = [...queue.split.values()];
    queue.split.clear();
    for (const job of toSplit) {
      const res = await handleSplitFolder(deps, job);
      if (res.status === "split") {
        splits.push({ folderId: job.folderId, children: res.children, folders: res.folders.length, movedDocuments: res.movedDocuments, movedConcepts: res.movedConcepts, remaining: res.remaining });
        log(`cartella divisa: ${res.children} figli → ${res.folders.length} sottocartelle`);
      }
    }
  }
  phases.hierarchyMs = Date.now() - t;

  // --- fact checking di un campione di concept
  t = Date.now();
  const verifyMs: number[] = [];
  const sample = queue.verify.slice(0, options.verify ?? 50);
  const verifyOutcomes: Record<string, number> = {};
  await mapConcurrent(sample, options.workers ?? 8, async (job) => {
    const one = Date.now();
    const res = await verifyConcept({ db, gateway, thresholds: options.thresholds, concurrency: 4 }, job);
    verifyOutcomes[res.status] = (verifyOutcomes[res.status] ?? 0) + 1;
    verifyMs.push(Date.now() - one);
  });
  phases.verifyMs = Date.now() - t;

  // --- ricalcolo completo dei permessi effettivi (dopo una modifica di ACL o gruppi)
  t = Date.now();
  const refreshed = await withOrg(db, orgId, (tx) => refreshEffectiveRead(tx));
  phases.permissionsRefreshMs = Date.now() - t;

  // --- ricerca sotto carico: utenti a caso, anche senza accesso allo space riservato
  const queries = scaleQueries(docs, options.queries ?? 200);
  t = Date.now();
  const searchMs: number[] = [];
  let emptyResults = 0;
  await mapConcurrent(queries, options.searchConcurrency ?? 8, async (q, i) => {
    const one = Date.now();
    const out = await hybridSearch({ db, gateway }, { orgId, userId: users[i % users.length]!, query: q, limit: 8, conceptLimit: 5 });
    searchMs.push(Date.now() - one);
    if (!out.passages.length) emptyResults++;
  });
  phases.searchMs = Date.now() - t;

  t = Date.now();
  const askMs: number[] = [];
  let found = 0;
  await mapConcurrent(queries.slice(0, options.asks ?? 20), options.searchConcurrency ?? 8, async (q, i) => {
    const one = Date.now();
    const out = await ask({ db, gateway }, { orgId, userId: users[i % users.length]!, question: q });
    askMs.push(Date.now() - one);
    if (out.found) found++;
  });
  phases.askMs = Date.now() - t;

  // --- volumi, costi e database
  const { metrics, costs, hnsw, tables } = await withOrg(db, orgId, async (tx) => {
    const metrics = await scaleMetrics(tx, { days: 1, folderSplitThreshold: options.split?.maxChildren });
    const costs = await tx.execute<{ task: string; calls: number; cost: string; input_tokens: string; output_tokens: string; subject_kind: string }>(sql`
      select task, split_part(coalesce(subject, ''), ':', 1) as subject_kind, count(*)::int as calls, sum(cost_usd)::text as cost,
        sum(input_tokens)::text as input_tokens, sum(output_tokens)::text as output_tokens
      from model_call group by 1, 2 order by 1, 2`);
    const dims = gateway.embeddingDimensions;
    const hnsw = await tx.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes where indexname in (${embeddingIndexName(dims, "chunk")}, ${embeddingIndexName(dims, "concept_version")})`);
    const tables = await tx.execute<{ table: string; bytes: string }>(sql`
      select relname as table, pg_total_relation_size(c.oid)::text as bytes
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and relname in ('document', 'chunk', 'concept_version', 'concept_source', 'effective_read', 'summary_node', 'claim_check', 'model_call')
      order by pg_total_relation_size(c.oid) desc`);
    return { metrics, costs: costs.rows, hnsw: hnsw.rows.map((r) => r.indexname), tables: tables.rows };
  });
  const sum = (rows: typeof costs, pred: (r: (typeof costs)[number]) => boolean) => rows.filter(pred).reduce((n, r) => n + Number(r.cost), 0);
  const indexingCost = sum(costs, (r) => r.subject_kind === "document");
  const hierarchyCost = sum(costs, (r) => r.subject_kind === "folder");
  const verifyCost = sum(costs, (r) => r.subject_kind === "concept");
  const askCost = sum(costs, (r) => r.subject_kind === "ask");
  const indexed = outcomes.indexed ?? 0;
  const warnings: string[] = [];
  if (hnsw.length < 2) {
    warnings.push(`indici HNSW per ${gateway.embeddingDimensions} dimensioni mancanti: la ricerca vettoriale scorre tutte le righe (pnpm db:migrate con EMBEDDING_DIMENSIONS, o --owner-url)`);
  }
  const maxChildren = options.split?.maxChildren ?? 0;
  const over = metrics.largestFolders.filter((f) => f.overSplitThreshold);
  if (over.length) warnings.push(`${over.length} cartelle restano oltre la soglia di ${maxChildren} figli diretti`);

  return {
    label,
    orgId,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    pipeline: PIPELINE_VERSION,
    embeddingDimensions: gateway.embeddingDimensions,
    corpus: {
      documents: docs.length,
      bytes: docs.reduce((n, d) => n + d.bytes.length, 0),
      spaces: spaces.size,
      folders: folders.size,
      users: userCount,
    },
    phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, v])),
    upload: { ...latency(uploadMs), perSecond: Math.round((docs.length / Math.max(phases.uploadMs!, 1)) * 1000 * 10) / 10 },
    indexing: {
      outcomes,
      chunks,
      perMinute: Math.round((indexed / Math.max(phases.indexMs!, 1)) * 60_000),
      documentMs: latency(indexMs),
      workers: options.workers ?? 8,
    },
    hierarchy: { summarizeRuns, splits, durationS: seconds(phases.hierarchyMs!) },
    factcheck: { concepts: sample.length, outcomes: verifyOutcomes, conceptMs: latency(verifyMs) },
    permissions: { effectiveReadRows: refreshed.rows, fullRefreshMs: phases.permissionsRefreshMs },
    search: { ...latency(searchMs), concurrency: options.searchConcurrency ?? 8, emptyResults, perSecond: Math.round((searchMs.length / Math.max(phases.searchMs!, 1)) * 1000 * 10) / 10 },
    answers: { ...latency(askMs), found },
    costs: {
      byTask: costs.map((r) => ({ task: r.task, subject: r.subject_kind, calls: r.calls, usd: Number(Number(r.cost).toFixed(6)), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens) })),
      indexingPerDocumentUsd: indexed ? Number((indexingCost / indexed).toFixed(6)) : null,
      indexingPer1000DocumentsUsd: indexed ? Number(((indexingCost + hierarchyCost) / indexed * 1000).toFixed(2)) : null,
      factcheckPerConceptUsd: sample.length ? Number((verifyCost / sample.length).toFixed(6)) : null,
      perAnswerUsd: askMs.length ? Number((askCost / askMs.length).toFixed(6)) : null,
    },
    metrics,
    database: { hnswIndexes: hnsw, tables: tables.map((r) => ({ table: r.table, mb: Math.round((Number(r.bytes) / 1048576) * 10) / 10 })) },
    warnings,
  };
}

export type ScaleReport = Awaited<ReturnType<typeof runScaleBenchmark>>;

/** Sintesi leggibile del report. */
export function formatScaleReport(r: ScaleReport): string {
  const ms = (x: number | null) => (x === null ? "-" : `${x} ms`);
  const lines = [
    `# Misure di scala: ${r.label}`,
    "",
    `${r.corpus.documents} documenti (${Math.round(r.corpus.bytes / 1048576)} MB), ${r.corpus.spaces} space, ${r.corpus.folders} cartelle iniziali, ${r.corpus.users} utenti; embedding a ${r.embeddingDimensions} dimensioni.`,
    "",
    "| Fase | Risultato |",
    "| --- | --- |",
    `| Caricamento | ${seconds(r.phases.uploadMs!)} s, ${r.upload.perSecond} documenti/s, p95 ${ms(r.upload.p95)} per documento |`,
    `| Indicizzazione | ${seconds(r.phases.indexMs!)} s con ${r.indexing.workers} in parallelo, ${r.indexing.perMinute} documenti/min, p50 ${ms(r.indexing.documentMs.p50)}, p95 ${ms(r.indexing.documentMs.p95)}; ${r.indexing.chunks} chunk; esiti ${JSON.stringify(r.indexing.outcomes)} |`,
    `| index.md e divisioni | ${r.hierarchy.durationS} s, ${r.hierarchy.summarizeRuns} rigenerazioni, ${r.hierarchy.splits.length} cartelle divise |`,
    `| Fact checking (campione) | ${r.factcheck.concepts} concept, p50 ${ms(r.factcheck.conceptMs.p50)}, p95 ${ms(r.factcheck.conceptMs.p95)} |`,
    `| Permessi effettivi | ${r.permissions.effectiveReadRows} righe, ricalcolo completo ${r.permissions.fullRefreshMs} ms |`,
    `| Ricerca ibrida | ${r.search.count} ricerche, ${r.search.concurrency} contemporanee: p50 ${ms(r.search.p50)}, p95 ${ms(r.search.p95)}, p99 ${ms(r.search.p99)}; ${r.search.perSecond}/s |`,
    `| Risposte | ${r.answers.count} domande: p50 ${ms(r.answers.p50)}, p95 ${ms(r.answers.p95)}; trovate ${r.answers.found} |`,
    "",
    `Costi: indicizzazione ${r.costs.indexingPerDocumentUsd ?? "-"} $ per documento (${r.costs.indexingPer1000DocumentsUsd ?? "-"} $ ogni 1000 documenti con gli index.md), fact checking ${r.costs.factcheckPerConceptUsd ?? "-"} $ per concept, ${r.costs.perAnswerUsd ?? "-"} $ per risposta.`,
    `Cartelle più grandi dopo le divisioni: ${r.metrics.largestFolders.slice(0, 3).map((f) => `${f.name} (${f.documents} documenti, ${f.folders} cartelle)`).join(", ")}.`,
    `index.md più lungo: ${r.metrics.indexFiles.maxChars ?? "-"} caratteri. Database: ${r.database.tables.map((x) => `${x.table} ${x.mb} MB`).join(", ")}.`,
  ];
  for (const w of r.warnings) lines.push(`\nAttenzione: ${w}`);
  return lines.join("\n");
}
