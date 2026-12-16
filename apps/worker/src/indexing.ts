import { createHash } from "node:crypto";
import {
  beginIndexing,
  existingSummaryHashes,
  folderChildCount,
  loadFolderSummaryInputs,
  loadReusableChunks,
  markIndexingFailed,
  saveFolderSummaries,
  saveIndexResult,
  withOrg,
  type Db,
  type FolderSummaryInputs,
  type IndexedChunkInput,
  type SummaryNodeInput,
} from "@sb/db";
import {
  audienceKey,
  buildConcepts,
  chunkDocument,
  embeddingText,
  GENERATOR,
  groupByAudience,
  joinPath,
  PROMPT_VERSION,
  reduceDocument,
  renderIndexFile,
  resolveCitations,
  slugify,
  summarizeChunk,
  summarizeFolder,
  type ChunkOptions,
  type FolderSplitOptions,
  type TextExtractor,
} from "@sb/indexing";
import { mapConcurrent, type ModelGateway } from "@sb/models";
import { contentHash, type BlobStorage } from "@sb/storage";
import { indexDocumentSchema, summarizeFolderSchema, type JobQueue } from "@sb/queue";

/**
 * Versione della pipeline: cambia quando cambiano prompt, chunking o ciò che si salva, e rende rieseguibili
 * i documenti. Il suffisso /2 aggiunge gli embedding dei concept: una reindicizzazione riusa riassunti ed
 * embedding dei chunk e rifà solo il reduce.
 */
export const PIPELINE_VERSION = `indexing/${PROMPT_VERSION}/2`;

/** Testo da cui si calcola l'embedding di un concept: titolo, descrizione e corpo senza note. */
export function conceptEmbeddingText(c: { frontmatter: { title?: string; description?: string }; body: string }): string {
  return [c.frontmatter.title, c.frontmatter.description, stripNotes(c.body)].filter(Boolean).join("\n\n");
}

export interface IndexingDeps {
  db: Db;
  storage: BlobStorage;
  gateway: ModelGateway;
  extractor: TextExtractor;
  queue: JobQueue;
  options: {
    conceptTypes: readonly string[];
    chunk?: ChunkOptions;
    /** Chiamate parallele ai modelli all'interno di un job (map dei chunk, reduce a gruppi, cartelle). */
    concurrency: number;
    reduceMaxInputChars?: number;
    /** Divisione automatica delle cartelle grandi (default: oltre 200 figli diretti). */
    split?: FolderSplitOptions;
  };
}

const sha256 = (s: string) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type IndexDocumentResult =
  | { status: "skipped"; reason: "missing" | "up_to_date" }
  | { status: "superseded" }
  | {
      status: "indexed";
      chunks: number;
      reusedSummaries: number;
      reusedEmbeddings: number;
      concepts: Record<string, number>;
    };

/**
 * Job document.index: estrazione, chunking, embedding e riassunti dei chunk in parallelo (map),
 * riassunto del documento e concept OKF (reduce), salvataggio, poi rigenerazione dell'index.md della cartella.
 * Un chunk invariato riusa riassunto ed embedding: un aggiornamento costa solo le parti cambiate.
 */
export async function handleIndexDocument(deps: IndexingDeps, data: unknown): Promise<IndexDocumentResult> {
  const job = indexDocumentSchema.parse(data);
  const { db, gateway, options } = deps;
  const begin = await withOrg(db, job.orgId, (tx) => beginIndexing(tx, job.documentId, PIPELINE_VERSION));
  if (begin.skip) return { status: "skipped", reason: begin.reason };
  const doc = begin.document;

  try {
    const bytes = await deps.storage.get(doc.storageKey);
    if (contentHash(bytes) !== doc.contentHash) {
      throw new Error(`il file in storage non corrisponde all'hash registrato (${doc.storageKey})`);
    }
    const extracted = await deps.extractor.extract({ bytes, mimeType: doc.mimeType, name: doc.name });
    const chunks = chunkDocument(extracted, options.chunk);
    const reusable = await withOrg(db, job.orgId, (tx) => loadReusableChunks(tx, doc.id));

    const ctx = { orgId: job.orgId, subject: `document:${doc.id}` };
    const summaryModel = await gateway.modelKey(job.orgId, "chunk_summary", ctx);
    const embeddingModel = await gateway.modelKey(job.orgId, "embedding", ctx);
    const dims = gateway.embeddingDimensions;

    // embedding: solo i chunk nuovi o calcolati con un altro modello
    const embeddings = new Map<number, number[]>();
    const toEmbed = chunks.filter((c) => {
      const r = reusable.get(c.contentHash);
      if (r?.embedding && r.embeddingModel === embeddingModel && r.embedding.length === dims) {
        embeddings.set(c.ordinal, r.embedding);
        return false;
      }
      return true;
    });
    const reusedEmbeddings = chunks.length - toEmbed.length;
    if (toEmbed.length) {
      const { vectors } = await gateway.embed(ctx, toEmbed.map(embeddingText));
      toEmbed.forEach((c, i) => embeddings.set(c.ordinal, vectors[i]!));
    }

    // map: riassunti dei chunk in parallelo, con riuso per chiave di idempotenza
    let reusedSummaries = 0;
    const summarized = await mapConcurrent(chunks, options.concurrency, async (c) => {
      const summaryKey = sha256(`${PROMPT_VERSION}|${summaryModel}|${c.contentHash}`);
      const r = reusable.get(c.contentHash);
      if (r && r.summaryKey === summaryKey && r.summary !== null) {
        reusedSummaries++;
        return { summary: r.summary, summaryKey };
      }
      const summary = await summarizeChunk(gateway, ctx, { documentName: doc.name, headingPath: c.headingPath, content: c.content });
      return { summary, summaryKey };
    });

    // reduce per documento
    const extraction = await reduceDocument(
      gateway,
      ctx,
      {
        documentName: doc.name,
        chunks: chunks.map((c, i) => ({ ordinal: c.ordinal, headingPath: c.headingPath, summary: summarized[i]!.summary })),
      },
      { conceptTypes: options.conceptTypes, concurrency: options.concurrency, maxInputChars: options.reduceMaxInputChars },
    );

    const sourceDoc = { id: doc.id, name: doc.name, lastModified: doc.updatedAt };
    const chunkRefs = chunks.map((c) => ({ ordinal: c.ordinal, locator: c.locator, headingPath: c.headingPath }));
    const generatedAt = new Date();
    const concepts = buildConcepts({
      document: sourceDoc,
      chunks: chunkRefs,
      extraction,
      folderPath: begin.folderNames.map(slugify).join("/"),
      generator: GENERATOR,
      generatedAt,
      spaceSlug: begin.spaceSlug,
    });
    // embedding dei concept, per la ricerca vettoriale sui concept
    const conceptVectors = concepts.length ? (await gateway.embed(ctx, concepts.map(conceptEmbeddingText))).vectors : [];
    const conceptsWithEmbedding = concepts.map((c, i) => ({ ...c, embedding: conceptVectors[i], embeddingModel }));
    const summary =
      resolveCitations(extraction.summary, sourceDoc, new Map(chunkRefs.map((c) => [c.ordinal, c])))?.body ??
      extraction.summary.replace(/\[\^[^\]]*\]/g, "").trim();

    const indexed: IndexedChunkInput[] = chunks.map((c, i) => ({
      ...c,
      embedding: embeddings.get(c.ordinal)!,
      embeddingModel,
      summary: summarized[i]!.summary,
      summaryKey: summarized[i]!.summaryKey,
    }));

    const saved = await withOrg(db, job.orgId, (tx) =>
      saveIndexResult(tx, {
        documentId: doc.id,
        contentHash: doc.contentHash,
        pipelineVersion: PIPELINE_VERSION,
        promptVersion: PROMPT_VERSION,
        generator: GENERATOR,
        summary,
        chunks: indexed,
        concepts: conceptsWithEmbedding,
      }),
    );
    // un caricamento più recente è già in coda: questo risultato si scarta senza segnare errori
    if (saved.superseded) return { status: "superseded" };

    await deps.queue.summarizeFolder({ orgId: job.orgId, spaceId: doc.spaceId, folderId: doc.folderId });
    // fact checking delle nuove versioni dei concept
    for (const conceptId of [...saved.concepts.created, ...saved.concepts.updated]) {
      await deps.queue.verifyConcept({ orgId: job.orgId, conceptId });
    }
    return {
      status: "indexed",
      chunks: chunks.length,
      reusedSummaries,
      reusedEmbeddings,
      concepts: Object.fromEntries(Object.entries(saved.concepts).map(([k, v]) => [k, v.length])),
    };
  } catch (e) {
    await withOrg(db, job.orgId, (tx) => markIndexingFailed(tx, doc.id, errorMessage(e)));
    throw e;
  }
}

type FolderItem =
  | { kind: "document"; ref: string; audience: string; doc: FolderSummaryInputs["documents"][number] }
  | {
      kind: "folder";
      ref: string;
      audience: string;
      folder: FolderSummaryInputs["subfolders"][number];
      node: FolderSummaryInputs["subfolders"][number]["nodes"][number];
    };

export interface SummarizeFolderResult {
  status: "missing" | "done";
  written?: number;
  unchanged?: number;
  removed?: number;
  /** La cartella supera la soglia di figli diretti: è stata accodata la divisione per argomento. */
  splitRequested?: boolean;
}

/**
 * Job folder.summarize: rigenera gli index.md di una cartella, uno per ogni pubblico distinto
 * (insieme di utenti che leggono i documenti), poi risale alla cartella superiore fino alla radice dello space.
 */
export async function handleSummarizeFolder(deps: IndexingDeps, data: unknown): Promise<SummarizeFolderResult> {
  const job = summarizeFolderSchema.parse(data);
  const { db, gateway } = deps;
  const inputs = await withOrg(db, job.orgId, (tx) => loadFolderSummaryInputs(tx, job.spaceId, job.folderId));
  if (!inputs) return { status: "missing" };

  const items: FolderItem[] = [
    ...inputs.documents.map((doc) => ({ kind: "document" as const, ref: `doc:${doc.id}`, audience: audienceKey(doc.readers), doc })),
    ...inputs.subfolders.flatMap((folder) =>
      folder.nodes.map((node) => ({ kind: "folder" as const, ref: `folder:${folder.id}`, audience: node.audienceKey, folder, node })),
    ),
  ];
  const groups = [...groupByAudience(items, (i) => i.audience)];
  const existing = await withOrg(db, job.orgId, (tx) => existingSummaryHashes(tx, job.spaceId, job.folderId));
  const title = inputs.folderName ?? inputs.spaceName;
  const folderPrefix = inputs.folderNames.map(slugify).join("/");
  const ctx = { orgId: job.orgId, subject: `folder:${job.spaceId}:${job.folderId ?? "root"}` };

  const unchanged: string[] = [];
  const toWrite = groups.filter(([key, group]) => {
    const prev = existing.get(key);
    const same = prev && prev.promptVersion === PROMPT_VERSION && prev.inputHash === groupHash(group);
    if (same) unchanged.push(key);
    return !same;
  });

  const nodes = await mapConcurrent(toWrite, deps.options.concurrency, async ([key, group]): Promise<SummaryNodeInput> => {
    const docIds = new Set(group.flatMap((i) => (i.kind === "document" ? [i.doc.id] : i.node.documentIds)));
    const index = await summarizeFolder(gateway, ctx, {
      title,
      items: group.map((i) =>
        i.kind === "document"
          ? { ref: i.ref, kind: "document", name: i.doc.name, summary: stripNotes(i.doc.summary) }
          : { ref: i.ref, kind: "folder", name: i.folder.name, summary: i.node.overview },
      ),
    });
    const describe = new Map(index.items.map((x) => [x.ref, x.description]));
    const concepts = new Map<string, { href: string; title: string; description?: string }>();
    for (const i of group) {
      if (i.kind !== "document") continue;
      for (const c of i.doc.concepts) {
        // un concept compare solo dove tutti i suoi documenti hanno lo stesso pubblico del riassunto
        if (!c.documentIds.every((d) => docIds.has(d))) continue;
        const href = folderPrefix && c.path.startsWith(`${folderPrefix}/`) ? c.path.slice(folderPrefix.length + 1) : c.path;
        concepts.set(c.id, { href, title: c.title ?? href, description: c.description ?? undefined });
      }
    }
    const body = renderIndexFile({
      title,
      overview: index.overview,
      folders: group.flatMap((i) =>
        i.kind === "folder"
          ? [{ href: joinPath(slugify(i.folder.name), "index.md"), title: i.folder.name, description: describe.get(i.ref) }]
          : [],
      ),
      concepts: [...concepts.values()],
      documents: group.flatMap((i) => (i.kind === "document" ? [{ title: i.doc.name, description: describe.get(i.ref) }] : [])),
    });
    return { audienceKey: key, overview: index.overview, body, inputHash: groupHash(group), documentIds: [...docIds].sort() };
  });

  const saved = await withOrg(db, job.orgId, (tx) =>
    saveFolderSummaries(tx, {
      spaceId: job.spaceId,
      folderId: job.folderId,
      promptVersion: PROMPT_VERSION,
      generatedBy: GENERATOR,
      nodes,
      unchanged,
    }),
  );

  // risale l'albero solo se qualcosa è cambiato
  if (job.folderId && (saved.written > 0 || saved.removed > 0)) {
    await deps.queue.summarizeFolder({ orgId: job.orgId, spaceId: job.spaceId, folderId: inputs.parentFolderId });
  }
  // cartella troppo grande: si divide per argomento, poi gli index.md si rigenerano
  const max = deps.options.split?.maxChildren ?? 0;
  let splitRequested = false;
  if (max > 0 && deps.queue.splitFolder) {
    const count = await withOrg(db, job.orgId, (tx) => folderChildCount(tx, job.spaceId, job.folderId));
    if (count.documents + count.folders > max) {
      await deps.queue.splitFolder({ orgId: job.orgId, spaceId: job.spaceId, folderId: job.folderId });
      splitRequested = true;
    }
  }
  return { status: "done", written: saved.written, unchanged: unchanged.length, removed: saved.removed, splitRequested };
}

function stripNotes(s: string): string {
  return s
    .replace(/^\[\^[^\]]+\]:.*$/gm, "")
    .replace(/\[\^[^\]]+\]/g, "")
    .trim();
}

function groupHash(group: readonly FolderItem[]): string {
  return sha256(
    JSON.stringify(
      group.map((i) =>
        i.kind === "document"
          ? [i.ref, i.doc.name, i.doc.summary, i.doc.concepts.map((c) => [c.path, c.title, c.description, c.documentIds])]
          : [i.ref, i.folder.name, i.node.overview, i.node.documentIds],
      ),
    ),
  );
}
