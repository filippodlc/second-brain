import { and, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { OkfFrontmatter, SbLocator } from "@sb/shared";
import { currentOrgId, type Tx } from "../client.ts";
import {
  chunk,
  concept,
  conceptProposal,
  conceptSource,
  conceptVersion,
  document,
  effectiveRead,
  folder,
  space,
  summaryNode,
  summaryNodeDocument,
} from "../schema.ts";
import { audit } from "./audit.ts";
import { createConcept, updateConcept } from "./concepts.ts";
import { appendChangeLog } from "./notifications.ts";

// ---------------------------------------------------------------------------
// Indicizzazione di un documento
// ---------------------------------------------------------------------------

/** Nomi delle cartelle dalla radice dello space fino a `folderId` compresa. */
export async function folderNamePath(tx: Tx, folderId: string | null): Promise<string[]> {
  if (!folderId) return [];
  const res = await tx.execute<{ name: string }>(sql`
    with recursive up(id, parent_id, name, depth) as (
      select id, parent_id, name, 0 from ${folder} where id = ${folderId}
      union all
      select f.id, f.parent_id, f.name, up.depth + 1 from ${folder} f join up on f.id = up.parent_id
    )
    select name from up order by depth desc`);
  return res.rows.map((r) => r.name);
}

export type BeginIndexingResult =
  | { skip: true; reason: "missing" | "up_to_date" }
  | {
      skip: false;
      document: typeof document.$inferSelect;
      spaceSlug: string;
      folderNames: string[];
    };

/**
 * Prende in carico un documento: se l'hash e la versione della pipeline coincidono con l'ultima
 * indicizzazione riuscita il job termina subito, altrimenti il documento passa a processing.
 */
export async function beginIndexing(tx: Tx, documentId: string, pipelineVersion: string): Promise<BeginIndexingResult> {
  const [d] = await tx.select().from(document).where(eq(document.id, documentId)).for("update");
  if (!d) return { skip: true, reason: "missing" };
  if (d.indexedHash === d.contentHash && d.pipelineVersion === pipelineVersion && d.status === "ready") {
    return { skip: true, reason: "up_to_date" };
  }
  const [updated] = await tx
    .update(document)
    .set({ status: "processing", error: null, indexingStartedAt: new Date() })
    .where(eq(document.id, documentId))
    .returning();
  const [s] = await tx.select({ slug: space.slug }).from(space).where(eq(space.id, d.spaceId));
  return { skip: false, document: updated!, spaceSlug: s!.slug, folderNames: await folderNamePath(tx, d.folderId) };
}

export async function markIndexingFailed(tx: Tx, documentId: string, error: string): Promise<void> {
  await tx
    .update(document)
    .set({ status: "failed", error: error.slice(0, 2000) })
    .where(eq(document.id, documentId));
}

export interface ReusableChunk {
  contentHash: string;
  summary: string | null;
  summaryKey: string | null;
  embedding: number[] | null;
  embeddingModel: string | null;
}

/** Chunk dell'indicizzazione precedente, per hash: riassunti ed embedding invariati si riusano. */
export async function loadReusableChunks(tx: Tx, documentId: string): Promise<Map<string, ReusableChunk>> {
  const rows = await tx
    .select({
      contentHash: chunk.contentHash,
      summary: chunk.summary,
      summaryKey: chunk.summaryKey,
      embedding: chunk.embedding,
      embeddingModel: chunk.embeddingModel,
    })
    .from(chunk)
    .where(eq(chunk.documentId, documentId));
  return new Map(rows.map((r) => [r.contentHash, r]));
}

export interface IndexedChunkInput {
  ordinal: number;
  headingPath: string[];
  content: string;
  locator: SbLocator;
  contentHash: string;
  embedding: number[];
  embeddingModel: string;
  summary: string;
  summaryKey: string;
}

export interface GeneratedConceptInput {
  path: string;
  frontmatter: OkfFrontmatter;
  body: string;
  sources: Array<{ sourceKey: string; documentId: string; locator: SbLocator }>;
  embedding?: number[];
  embeddingModel?: string;
}

export interface SaveIndexResultInput {
  documentId: string;
  /** Hash del contenuto indicizzato: se nel frattempo è cambiato, il risultato si scarta. */
  contentHash: string;
  pipelineVersion: string;
  promptVersion: string;
  generator: string;
  summary: string;
  chunks: readonly IndexedChunkInput[];
  concepts: readonly GeneratedConceptInput[];
}

export interface ConceptChanges {
  created: string[];
  updated: string[];
  unchanged: string[];
  proposed: string[];
  deprecated: string[];
}

/** Confronto del contenuto ignorando la data di generazione. */
function sameContent(a: { frontmatter: OkfFrontmatter; body: string }, b: { frontmatter: OkfFrontmatter; body: string }) {
  const strip = (fm: OkfFrontmatter) => JSON.stringify({ ...fm, generated: fm.generated ? { by: fm.generated.by } : undefined });
  return a.body === b.body && strip(a.frontmatter) === strip(b.frontmatter);
}

/** Documenti citati dalla versione corrente di ciascun concept. */
async function currentSourceDocuments(tx: Tx, conceptIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!conceptIds.length) return out;
  const rows = await tx
    .select({ conceptId: conceptSource.conceptId, documentId: conceptSource.documentId })
    .from(conceptSource)
    .innerJoin(
      concept,
      and(eq(concept.id, conceptSource.conceptId), eq(concept.currentVersion, conceptSource.conceptVersion)),
    )
    .where(and(inArray(conceptSource.conceptId, conceptIds), eq(conceptSource.kind, "document")));
  for (const r of rows) {
    if (!out.has(r.conceptId)) out.set(r.conceptId, new Set());
    out.get(r.conceptId)!.add(r.documentId!);
  }
  return out;
}

async function propose(
  tx: Tx,
  orgId: string,
  c: { id: string; currentVersion: number },
  input: SaveIndexResultInput,
  content: Omit<GeneratedConceptInput, "path">,
  reason: string,
) {
  // una sola proposta aperta per concept e documento: la più recente sostituisce la precedente
  await tx
    .delete(conceptProposal)
    .where(
      and(
        eq(conceptProposal.conceptId, c.id),
        eq(conceptProposal.documentId, input.documentId),
        eq(conceptProposal.status, "pending"),
      ),
    );
  await tx.insert(conceptProposal).values({
    orgId,
    conceptId: c.id,
    baseVersion: c.currentVersion,
    frontmatter: content.frontmatter,
    body: content.body,
    sources: content.sources,
    generatedBy: input.generator,
    promptVersion: input.promptVersion,
    documentId: input.documentId,
    reason,
  });
}

/**
 * Salva il risultato dell'indicizzazione in un'unica transazione: chunk, riassunto, stato del documento
 * e concept. Un concept corretto a mano o che cita anche altri documenti non viene sovrascritto: si crea
 * una proposta di differenza. I concept che il documento non produce più passano a deprecated.
 */
export async function saveIndexResult(
  tx: Tx,
  input: SaveIndexResultInput,
): Promise<{ superseded: true } | { superseded: false; concepts: ConceptChanges }> {
  const orgId = await currentOrgId(tx);
  const [d] = await tx.select().from(document).where(eq(document.id, input.documentId)).for("update");
  if (!d || d.contentHash !== input.contentHash) return { superseded: true };

  await tx.delete(chunk).where(eq(chunk.documentId, d.id));
  for (let i = 0; i < input.chunks.length; i += 200) {
    await tx.insert(chunk).values(
      input.chunks.slice(i, i + 200).map((c) => ({
        orgId,
        documentId: d.id,
        ordinal: c.ordinal,
        headingPath: c.headingPath,
        content: c.content,
        locator: c.locator,
        contentHash: c.contentHash,
        embedding: c.embedding,
        embeddingModel: c.embeddingModel,
        summary: c.summary || null,
        summaryKey: c.summaryKey,
      })),
    );
  }

  const changes: ConceptChanges = { created: [], updated: [], unchanged: [], proposed: [], deprecated: [] };
  const paths = input.concepts.map((c) => c.path);
  const existingByPath = new Map(
    (paths.length
      ? await tx.select().from(concept).where(and(eq(concept.spaceId, d.spaceId), inArray(concept.path, paths)))
      : []
    ).map((c) => [c.path, c]),
  );

  // concept generati in precedenza da questo documento (versione corrente)
  const previous = await tx
    .selectDistinct({ id: concept.id, path: concept.path, currentVersion: concept.currentVersion, humanEdited: concept.humanEdited, status: concept.status })
    .from(concept)
    .innerJoin(
      conceptSource,
      and(eq(conceptSource.conceptId, concept.id), eq(conceptSource.conceptVersion, concept.currentVersion)),
    )
    .where(and(eq(conceptSource.documentId, d.id), paths.length ? notInArray(concept.path, paths) : undefined));

  const sourceDocs = await currentSourceDocuments(tx, [
    ...[...existingByPath.values()].map((c) => c.id),
    ...previous.map((p) => p.id),
  ]);
  const onlyThisDocument = (conceptId: string) => {
    const docs = sourceDocs.get(conceptId);
    return !docs || [...docs].every((id) => id === d.id);
  };

  for (const gen of input.concepts) {
    const content = {
      frontmatter: gen.frontmatter,
      body: gen.body,
      generatedBy: input.generator,
      promptVersion: input.promptVersion,
      changeNote: `indicizzazione di ${d.name} (revisione ${d.revision})`,
      sources: gen.sources,
      embedding: gen.embedding,
      embeddingModel: gen.embeddingModel,
    };
    const existing = existingByPath.get(gen.path);
    if (!existing) {
      const c = await createConcept(tx, { spaceId: d.spaceId, folderId: d.folderId, path: gen.path, ...content });
      changes.created.push(c.id);
    await appendChangeLog(tx, { spaceId: d.spaceId, conceptId: c.id, conceptPath: gen.path, action: "creato", actor: input.generator, summary: `da ${d.name} (revisione ${d.revision})` });
      continue;
    }
    const [current] = await tx
      .select({
        id: conceptVersion.id,
        frontmatter: conceptVersion.frontmatter,
        body: conceptVersion.body,
        embeddingModel: conceptVersion.embeddingModel,
      })
      .from(conceptVersion)
      .where(and(eq(conceptVersion.conceptId, existing.id), eq(conceptVersion.version, existing.currentVersion)));
    if (current && sameContent(current, gen)) {
      // contenuto invariato: si aggiorna solo l'embedding se manca o viene da un altro modello
      if (gen.embedding && current.embeddingModel !== (gen.embeddingModel ?? null)) {
        await tx
          .update(conceptVersion)
          .set({ embedding: gen.embedding, embeddingModel: gen.embeddingModel ?? null })
          .where(eq(conceptVersion.id, current.id));
      }
      changes.unchanged.push(existing.id);
      continue;
    }
    if (existing.humanEdited || !onlyThisDocument(existing.id)) {
      await propose(tx, orgId, existing, input, gen, existing.humanEdited ? "human_edited" : "shared_sources");
      changes.proposed.push(existing.id);
    await appendChangeLog(tx, { spaceId: d.spaceId, conceptId: existing.id, conceptPath: existing.path, action: "proposta", actor: input.generator, summary: `differenza da ${d.name} (revisione ${d.revision}) in attesa di revisione` });
      continue;
    }
    await updateConcept(tx, existing.id, existing.currentVersion, content);
    changes.updated.push(existing.id);
    await appendChangeLog(tx, { spaceId: d.spaceId, conceptId: existing.id, conceptPath: existing.path, action: "aggiornato", actor: input.generator, summary: `da ${d.name} (revisione ${d.revision})` });

  }

  for (const p of previous) {
    if (p.status === "deprecated" || !onlyThisDocument(p.id)) continue;
    const [current] = await tx
      .select()
      .from(conceptVersion)
      .where(and(eq(conceptVersion.conceptId, p.id), eq(conceptVersion.version, p.currentVersion)));
    const sources = await tx
      .select()
      .from(conceptSource)
      .where(and(eq(conceptSource.conceptId, p.id), eq(conceptSource.conceptVersion, p.currentVersion)));
    const deprecated = {
      frontmatter: { ...current!.frontmatter, status: "deprecated" as const },
      body: current!.body,
      sources: sources.map((s) => ({ sourceKey: s.sourceKey, documentId: s.documentId!, locator: s.locator })),
    };
    if (p.humanEdited) {
      await propose(tx, orgId, p, input, deprecated, "no_longer_generated");
      changes.proposed.push(p.id);
      continue;
    }
    await updateConcept(tx, p.id, p.currentVersion, {
      ...deprecated,
      generatedBy: input.generator,
      promptVersion: input.promptVersion,
      changeNote: `non più presente in ${d.name} (revisione ${d.revision})`,
    });
    changes.deprecated.push(p.id);
    await appendChangeLog(tx, { spaceId: d.spaceId, conceptId: p.id, conceptPath: p.path, action: "deprecato", actor: input.generator, summary: `non più presente in ${d.name} (revisione ${d.revision})` });

  }

  await tx
    .update(document)
    .set({
      status: "ready",
      error: null,
      summary: input.summary || null,
      indexedHash: input.contentHash,
      pipelineVersion: input.pipelineVersion,
      indexedAt: new Date(),
      indexingMs: sql`case when ${document.indexingStartedAt} is null then null
        else round(extract(epoch from (clock_timestamp() - ${document.indexingStartedAt})) * 1000)::int end`,
    })
    .where(eq(document.id, d.id));

  await audit(tx, {
    actor: `process:indexing`,
    action: "document.indexed",
    resourceType: "document",
    resourceId: d.id,
    details: {
      contentHash: input.contentHash,
      pipelineVersion: input.pipelineVersion,
      chunks: input.chunks.length,
      concepts: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.length])),
    },
  });
  return { superseded: false, concepts: changes };
}

// ---------------------------------------------------------------------------
// Riassunti di cartella (index.md)
// ---------------------------------------------------------------------------

export interface FolderSummaryInputs {
  spaceId: string;
  spaceName: string;
  folderId: string | null;
  folderName: string | null;
  parentFolderId: string | null;
  /** Nomi delle cartelle dalla radice dello space fino a questa compresa. */
  folderNames: string[];
  documents: Array<{
    id: string;
    name: string;
    summary: string;
    readers: string[];
    concepts: Array<{ id: string; path: string; title: string | null; description: string | null; documentIds: string[] }>;
  }>;
  subfolders: Array<{
    id: string;
    name: string;
    nodes: Array<{ audienceKey: string; overview: string; documentIds: string[] }>;
  }>;
}

/** Tutto ciò che serve a generare gli index.md di una cartella (o della radice dello space). */
export async function loadFolderSummaryInputs(
  tx: Tx,
  spaceId: string,
  folderId: string | null,
): Promise<FolderSummaryInputs | null> {
  const [s] = await tx.select().from(space).where(eq(space.id, spaceId));
  if (!s) return null;
  let f: typeof folder.$inferSelect | undefined;
  if (folderId) {
    [f] = await tx.select().from(folder).where(and(eq(folder.id, folderId), eq(folder.spaceId, spaceId)));
    if (!f) return null;
  }

  const docs = await tx
    .select({ id: document.id, name: document.name, summary: document.summary })
    .from(document)
    .where(
      and(
        eq(document.spaceId, spaceId),
        folderId ? eq(document.folderId, folderId) : isNull(document.folderId),
        eq(document.status, "ready"),
      ),
    )
    .orderBy(document.name);
  const docIds = docs.map((d) => d.id);

  const readers = docIds.length
    ? await tx
        .select({ documentId: effectiveRead.documentId, userId: effectiveRead.userId })
        .from(effectiveRead)
        .where(inArray(effectiveRead.documentId, docIds))
    : [];

  const conceptRows = docIds.length
    ? await tx
        .select({
          id: concept.id,
          path: concept.path,
          title: concept.title,
          frontmatter: conceptVersion.frontmatter,
          documentId: conceptSource.documentId,
        })
        .from(concept)
        .innerJoin(
          conceptVersion,
          and(eq(conceptVersion.conceptId, concept.id), eq(conceptVersion.version, concept.currentVersion)),
        )
        .innerJoin(
          conceptSource,
          and(eq(conceptSource.conceptId, concept.id), eq(conceptSource.conceptVersion, concept.currentVersion)),
        )
        .where(
          and(
            eq(concept.spaceId, spaceId),
            folderId ? eq(concept.folderId, folderId) : isNull(concept.folderId),
            ne(concept.status, "deprecated"),
            eq(conceptSource.kind, "document"),
          ),
        )
        .orderBy(concept.path)
    : [];
  const concepts = new Map<string, { id: string; path: string; title: string | null; description: string | null; documentIds: Set<string> }>();
  for (const r of conceptRows) {
    const c = concepts.get(r.id) ?? {
      id: r.id,
      path: r.path,
      title: r.title,
      description: r.frontmatter.description ?? null,
      documentIds: new Set<string>(),
    };
    c.documentIds.add(r.documentId!);
    concepts.set(r.id, c);
  }

  const subs = await tx
    .select({ id: folder.id, name: folder.name })
    .from(folder)
    .where(and(eq(folder.spaceId, spaceId), folderId ? eq(folder.parentId, folderId) : isNull(folder.parentId)))
    .orderBy(folder.name);
  const subIds = subs.map((x) => x.id);
  const nodeRows = subIds.length
    ? await tx
        .select({
          folderId: summaryNode.folderId,
          id: summaryNode.id,
          audienceKey: summaryNode.audienceKey,
          overview: summaryNode.overview,
          documentId: summaryNodeDocument.documentId,
        })
        .from(summaryNode)
        .innerJoin(summaryNodeDocument, eq(summaryNodeDocument.nodeId, summaryNode.id))
        .where(inArray(summaryNode.folderId, subIds))
    : [];
  const nodes = new Map<string, { folderId: string; audienceKey: string; overview: string; documentIds: string[] }>();
  for (const r of nodeRows) {
    const n = nodes.get(r.id) ?? { folderId: r.folderId!, audienceKey: r.audienceKey, overview: r.overview, documentIds: [] };
    n.documentIds.push(r.documentId);
    nodes.set(r.id, n);
  }

  return {
    spaceId,
    spaceName: s.name,
    folderId,
    folderName: f?.name ?? null,
    parentFolderId: f?.parentId ?? null,
    folderNames: await folderNamePath(tx, folderId),
    documents: docs.map((d) => ({
      id: d.id,
      name: d.name,
      summary: d.summary ?? "",
      readers: readers.filter((r) => r.documentId === d.id).map((r) => r.userId),
      concepts: [...concepts.values()]
        .filter((c) => c.documentIds.has(d.id))
        .map((c) => ({ ...c, documentIds: [...c.documentIds] })),
    })),
    subfolders: subs.map((sf) => ({
      id: sf.id,
      name: sf.name,
      nodes: [...nodes.values()]
        .filter((n) => n.folderId === sf.id)
        .map(({ audienceKey, overview, documentIds }) => ({ audienceKey, overview, documentIds: documentIds.sort() })),
    })),
  };
}

export interface SummaryNodeInput {
  audienceKey: string;
  overview: string;
  body: string;
  inputHash: string;
  documentIds: readonly string[];
}

/** Hash degli input dei nodi esistenti della cartella, per saltare le rigenerazioni inutili. */
export async function existingSummaryHashes(tx: Tx, spaceId: string, folderId: string | null) {
  const rows = await tx
    .select({ audienceKey: summaryNode.audienceKey, inputHash: summaryNode.inputHash, promptVersion: summaryNode.promptVersion })
    .from(summaryNode)
    .where(and(eq(summaryNode.spaceId, spaceId), folderId ? eq(summaryNode.folderId, folderId) : isNull(summaryNode.folderId)));
  return new Map(rows.map((r) => [r.audienceKey, r]));
}

/**
 * Sostituisce gli index.md della cartella: aggiorna i nodi per pubblico, aggiorna i documenti coperti,
 * elimina i nodi dei pubblici che non esistono più. I nodi con `unchanged` restano come sono.
 */
export async function saveFolderSummaries(
  tx: Tx,
  input: {
    spaceId: string;
    folderId: string | null;
    promptVersion: string;
    generatedBy: string;
    nodes: readonly SummaryNodeInput[];
    unchanged: readonly string[];
  },
): Promise<{ written: number; removed: number }> {
  const orgId = await currentOrgId(tx);
  // due job sulla stessa cartella non scrivono mai insieme
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`summary:${input.spaceId}:${input.folderId ?? "root"}`}))`);
  const keep = [...input.nodes.map((n) => n.audienceKey), ...input.unchanged];
  const where = and(
    eq(summaryNode.spaceId, input.spaceId),
    input.folderId ? eq(summaryNode.folderId, input.folderId) : isNull(summaryNode.folderId),
  );
  const removed = await tx
    .delete(summaryNode)
    .where(and(where, keep.length ? notInArray(summaryNode.audienceKey, keep) : undefined))
    .returning({ id: summaryNode.id });

  for (const n of input.nodes) {
    const values = {
      overview: n.overview,
      body: n.body,
      inputHash: n.inputHash,
      promptVersion: input.promptVersion,
      generatedBy: input.generatedBy,
      generatedAt: new Date(),
    };
    const [row] = await tx
      .insert(summaryNode)
      .values({ orgId, spaceId: input.spaceId, folderId: input.folderId, audienceKey: n.audienceKey, ...values })
      .onConflictDoUpdate({ target: [summaryNode.spaceId, summaryNode.folderId, summaryNode.audienceKey], set: values })
      .returning({ id: summaryNode.id });
    await tx.delete(summaryNodeDocument).where(eq(summaryNodeDocument.nodeId, row!.id));
    if (n.documentIds.length) {
      await tx
        .insert(summaryNodeDocument)
        .values(n.documentIds.map((documentId) => ({ orgId, nodeId: row!.id, documentId })));
    }
  }
  return { written: input.nodes.length, removed: removed.length };
}

/**
 * index.md visibili a un utente: deve poter leggere tutti i documenti coperti dal riassunto.
 * Come per i concept, un riassunto non si mostra mai a metà.
 */
export async function listVisibleSummaries(tx: Tx, userId: string, options: { spaceId: string; folderId?: string | null }) {
  return tx
    .select({
      id: summaryNode.id,
      spaceId: summaryNode.spaceId,
      folderId: summaryNode.folderId,
      overview: summaryNode.overview,
      body: summaryNode.body,
      generatedAt: summaryNode.generatedAt,
    })
    .from(summaryNode)
    .where(
      and(
        eq(summaryNode.spaceId, options.spaceId),
        options.folderId === undefined
          ? undefined
          : options.folderId
            ? eq(summaryNode.folderId, options.folderId)
            : isNull(summaryNode.folderId),
        sql`exists (select 1 from ${summaryNodeDocument} snd where snd.node_id = ${summaryNode.id})`,
        sql`not exists (
          select 1 from ${summaryNodeDocument} snd
          where snd.node_id = ${summaryNode.id}
            and not exists (
              select 1 from ${effectiveRead} er where er.user_id = ${userId} and er.document_id = snd.document_id))`,
      ),
    )
    .orderBy(summaryNode.generatedAt);
}
