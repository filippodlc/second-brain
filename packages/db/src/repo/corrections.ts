import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { PermissionResolver } from "@sb/permissions";
import type { OkfFrontmatter, SbLocator } from "@sb/shared";
import { currentOrgId, type Tx } from "../client.ts";
import { answerTestCase, appUser, concept, conceptCorrection, conceptSource, conceptVersion, document } from "../schema.ts";
import { audit } from "./audit.ts";
import { ConceptConflictError, updateConcept, type ConceptSourceInput } from "./concepts.ts";
import {
  appendChangeLog,
  canSeeConcept,
  conceptEditors,
  conceptWriteResource,
  notify,
  notifyConceptFollowers,
} from "./notifications.ts";
import { loadOrgSnapshot } from "./permissions.ts";

/**
 * Correzioni dalla chat. Il modello prepara la proposta (pacchetto answering), qui vivono stato, permessi e
 * pubblicazione: nessuna correzione si pubblica senza la conferma di una persona con write sul concept.
 *
 * Stati: pending (proposta mostrata a chi l'ha chiesta) → published, oppure in_review (coda dei responsabili)
 * → published o rejected. superseded: il concept è cambiato nel frattempo (controllo ottimistico di versione).
 */

export type CorrectionSourceType = "document" | "note" | "superseded";

export interface CorrectionConflict {
  sentence: string;
  sourceKeys: string[];
}

export interface NewCorrection {
  conceptId: string;
  baseVersion: number;
  proposedBy: string;
  messageId?: string | null;
  comment: string;
  sourceType: CorrectionSourceType;
  sourceDocumentId?: string | null;
  frontmatter: OkfFrontmatter;
  body: string;
  sources: ConceptSourceInput[];
  conflicts: CorrectionConflict[];
  generatedBy: string;
}

export async function createCorrection(tx: Tx, input: NewCorrection) {
  const [row] = await tx
    .insert(conceptCorrection)
    .values({
      orgId: await currentOrgId(tx),
      conceptId: input.conceptId,
      baseVersion: input.baseVersion,
      proposedBy: input.proposedBy,
      messageId: input.messageId ?? null,
      comment: input.comment,
      sourceType: input.sourceType,
      sourceDocumentId: input.sourceDocumentId ?? null,
      frontmatter: input.frontmatter,
      body: input.body,
      sources: input.sources,
      conflicts: input.conflicts,
      generatedBy: input.generatedBy,
    })
    .returning();
  await audit(tx, {
    actor: `human:${input.proposedBy}`,
    action: "correction.proposed",
    resourceType: "concept",
    resourceId: input.conceptId,
    details: { correctionId: row!.id, sourceType: input.sourceType, conflicts: input.conflicts.length },
  });
  return row!;
}

type CorrectionRow = typeof conceptCorrection.$inferSelect;

/** Fonti della versione corrente di un concept nel formato di ConceptSourceInput, per ricomporre una nuova versione. */
export async function currentConceptSources(tx: Tx, conceptId: string, version: number): Promise<ConceptSourceInput[]> {
  const rows = await tx
    .select()
    .from(conceptSource)
    .where(and(eq(conceptSource.conceptId, conceptId), eq(conceptSource.conceptVersion, version)))
    .orderBy(conceptSource.sourceKey);
  return rows.map((s): ConceptSourceInput =>
    s.kind === "note"
      ? { sourceKey: s.sourceKey, kind: "note", noteText: s.noteText!, noteAuthorId: s.noteAuthorId!, locator: s.locator }
      : { sourceKey: s.sourceKey, documentId: s.documentId!, locator: s.locator },
  );
}

/**
 * Frasi della versione corrente che citano documenti ancora validi (esistono, stesso hash letto in
 * generazione): se la correzione le toglie o le cambia, contraddice un documento valido.
 */
export async function validDocumentSourceKeys(tx: Tx, conceptId: string, version: number): Promise<Set<string>> {
  const rows = await tx
    .select({ key: conceptSource.sourceKey, hash: conceptSource.documentHash, current: document.contentHash })
    .from(conceptSource)
    .innerJoin(document, eq(document.id, conceptSource.documentId))
    .where(and(eq(conceptSource.conceptId, conceptId), eq(conceptSource.conceptVersion, version), eq(conceptSource.kind, "document")));
  return new Set(rows.filter((r) => r.hash === r.current).map((r) => r.key));
}

async function visibleCorrection(tx: Tx, userId: string, correctionId: string) {
  const [c] = await tx.select().from(conceptCorrection).where(eq(conceptCorrection.id, correctionId)).for("update");
  if (!c) return null;
  // chi non vede il concept non deve sapere che la correzione esiste
  if (!(await canSeeConcept(tx, userId, c.conceptId))) return null;
  return c;
}

/** Correzione con il testo della versione su cui è calcolata, per mostrare le due versioni affiancate. */
export async function getCorrectionForUser(tx: Tx, userId: string, correctionId: string) {
  const [c] = await tx.select().from(conceptCorrection).where(eq(conceptCorrection.id, correctionId));
  if (!c || !(await canSeeConcept(tx, userId, c.conceptId))) return null;
  // la vede chi l'ha proposta e chi può decidere
  const [k] = await tx.select().from(concept).where(eq(concept.id, c.conceptId));
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  const canDecide = resolver.check(userId, conceptWriteResource(k!), "write").allowed;
  if (c.proposedBy !== userId && !canDecide) return null;
  const [base] = await tx
    .select({ body: conceptVersion.body, frontmatter: conceptVersion.frontmatter })
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, c.conceptId), eq(conceptVersion.version, c.baseVersion)));
  return {
    ...c,
    concept: { id: k!.id, path: k!.path, title: k!.title, spaceId: k!.spaceId, currentVersion: k!.currentVersion },
    base: base ?? null,
    canDecide,
  };
}

/**
 * Correzioni dell'utente (mine) o coda di revisione (review): correzioni in_review sui concept che l'utente
 * vede e può modificare.
 */
export async function listCorrections(tx: Tx, userId: string, scope: "mine" | "review", options: { limit?: number } = {}) {
  const rows = await tx
    .select({ c: conceptCorrection, path: concept.path, title: concept.title, spaceId: concept.spaceId, folderId: concept.folderId, proposer: appUser.displayName })
    .from(conceptCorrection)
    .innerJoin(concept, eq(concept.id, conceptCorrection.conceptId))
    .innerJoin(appUser, eq(appUser.id, conceptCorrection.proposedBy))
    .where(scope === "mine" ? eq(conceptCorrection.proposedBy, userId) : eq(conceptCorrection.status, "in_review"))
    .orderBy(desc(conceptCorrection.createdAt))
    .limit(Math.min(options.limit ?? 100, 500));
  const resolver = scope === "review" ? new PermissionResolver(await loadOrgSnapshot(tx)) : null;
  const out = [];
  for (const r of rows) {
    if (!(await canSeeConcept(tx, userId, r.c.conceptId))) continue;
    if (resolver && !resolver.check(userId, conceptWriteResource(r), "write").allowed) continue;
    out.push({
      id: r.c.id,
      conceptId: r.c.conceptId,
      path: r.path,
      title: r.title,
      proposedBy: r.c.proposedBy,
      proposerName: r.proposer,
      comment: r.c.comment,
      sourceType: r.c.sourceType,
      status: r.c.status,
      conflicts: r.c.conflicts,
      baseVersion: r.c.baseVersion,
      publishedVersion: r.c.publishedVersion,
      createdAt: r.c.createdAt,
    });
  }
  return out;
}

export type CorrectionResult =
  | { status: "not_found" }
  | { status: "forbidden"; message: string }
  | { status: "invalid_state"; current: string }
  | { status: "conflict"; currentVersion: number }
  | { status: "in_review"; reviewers: number }
  | { status: "published"; conceptId: string; version: number }
  | { status: "rejected" };

/** Embedding della nuova versione, calcolato da chi chiama (serve il gateway dei modelli). */
export type EmbeddingFor = (c: { frontmatter: OkfFrontmatter; body: string }) => Promise<{ embedding: number[]; embeddingModel: string } | null>;

async function isOrgAdmin(tx: Tx, userId: string) {
  const [u] = await tx.select({ role: appUser.role }).from(appUser).where(eq(appUser.id, userId));
  return u?.role === "owner" || u?.role === "admin";
}

async function publish(tx: Tx, c: CorrectionRow, deciderId: string, note: string | undefined, embeddingFor?: EmbeddingFor): Promise<CorrectionResult> {
  const [k] = await tx.select().from(concept).where(eq(concept.id, c.conceptId));
  if (!k) return { status: "not_found" };
  if (k.currentVersion !== c.baseVersion) {
    await tx.update(conceptCorrection).set({ status: "superseded", decidedBy: deciderId, decidedAt: new Date() }).where(eq(conceptCorrection.id, c.id));
    return { status: "conflict", currentVersion: k.currentVersion };
  }
  const now = new Date();
  const author = `human:${c.proposedBy}`;
  const frontmatter: OkfFrontmatter = { ...c.frontmatter, generated: { by: author, at: now.toISOString() } };
  // OKF v0.3: una verifica vale solo se successiva all'ultima modifica
  delete frontmatter.verified;
  const emb = embeddingFor ? await embeddingFor({ frontmatter, body: c.body }) : null;
  const changeNote =
    deciderId === c.proposedBy ? `Correzione dalla chat: ${c.comment}` : `Correzione dalla chat, approvata da human:${deciderId}: ${c.comment}`;
  let row;
  try {
    row = await updateConcept(tx, k.id, c.baseVersion, {
      frontmatter,
      body: c.body,
      generatedBy: author,
      changeNote: changeNote.slice(0, 2000),
      sources: c.sources as ConceptSourceInput[],
      ...(emb ? { embedding: emb.embedding, embeddingModel: emb.embeddingModel } : {}),
    });
  } catch (e) {
    if (e instanceof ConceptConflictError) {
      await tx.update(conceptCorrection).set({ status: "superseded", decidedBy: deciderId, decidedAt: now }).where(eq(conceptCorrection.id, c.id));
      const [cur] = await tx.select({ v: concept.currentVersion }).from(concept).where(eq(concept.id, k.id));
      return { status: "conflict", currentVersion: cur?.v ?? k.currentVersion };
    }
    throw e;
  }
  await tx
    .update(conceptCorrection)
    .set({ status: "published", publishedVersion: row.currentVersion, decidedBy: deciderId, decidedAt: now, decisionNote: note ?? null })
    .where(eq(conceptCorrection.id, c.id));

  // ogni correzione confermata diventa un caso del set di test sulle risposte
  if (c.messageId) {
    const question = await questionBefore(tx, c.messageId);
    if (question) {
      await tx
        .insert(answerTestCase)
        .values({ orgId: k.orgId, question, reference: c.comment, conceptId: k.id, correctionId: c.id, createdBy: deciderId })
        .onConflictDoNothing();
    }
  }
  await audit(tx, {
    actor: `human:${deciderId}`,
    action: "correction.published",
    resourceType: "concept",
    resourceId: k.id,
    details: { correctionId: c.id, version: row.currentVersion, proposedBy: c.proposedBy, sourceType: c.sourceType },
  });
  await appendChangeLog(tx, {
    spaceId: k.spaceId,
    conceptId: k.id,
    conceptPath: k.path,
    action: "corretto",
    actor: author,
    summary: `versione ${row.currentVersion}, correzione dalla chat${deciderId !== c.proposedBy ? ` approvata da human:${deciderId}` : ""}`,
  });
  const title = k.title ?? k.path;
  await notifyConceptFollowers(tx, {
    conceptId: k.id,
    kind: "concept.corrected",
    title: `Corretto: ${title}`,
    body: c.comment.slice(0, 500),
    exclude: [deciderId, c.proposedBy],
  });
  if (deciderId !== c.proposedBy) {
    await notify(tx, [c.proposedBy], {
      kind: "correction.published",
      title: `La tua correzione di "${title}" è pubblicata`,
      body: note ?? null,
      resourceType: "concept",
      resourceId: k.id,
      spaceId: k.spaceId,
    });
  }
  if (c.sourceType === "superseded") await requestDocumentUpdate(tx, c, k);
  return { status: "published", conceptId: k.id, version: row.currentVersion };
}

/** Documento superato: i responsabili dello space ricevono la richiesta di caricarne la nuova versione. */
async function requestDocumentUpdate(tx: Tx, c: CorrectionRow, k: typeof concept.$inferSelect) {
  if (!c.sourceDocumentId) return;
  const [d] = await tx.select({ id: document.id, name: document.name, spaceId: document.spaceId, folderId: document.folderId }).from(document).where(eq(document.id, c.sourceDocumentId));
  if (!d) return;
  const snapshot = await loadOrgSnapshot(tx);
  const resolver = new PermissionResolver(snapshot);
  const res = d.folderId ? { type: "folder" as const, id: d.folderId } : { type: "space" as const, id: d.spaceId };
  const to = snapshot.users.filter((u) => u.active && resolver.check(u.id, { type: "document", id: d.id }, "read").allowed && resolver.check(u.id, res, "write").allowed).map((u) => u.id);
  await notify(tx, to, {
    kind: "document.update_requested",
    title: `Caricare la nuova versione di ${d.name}`,
    body: `Segnalato come superato in una correzione di "${k.title ?? k.path}": ${c.comment.slice(0, 400)}`,
    resourceType: "document",
    resourceId: d.id,
    spaceId: d.spaceId,
  });
}

async function questionBefore(tx: Tx, messageId: string): Promise<string | null> {
  const res = await tx.execute<{ content: string }>(sql`
    select q.content from chat_message a
    join chat_message q on q.conversation_id = a.conversation_id and q.role = 'user' and q.created_at <= a.created_at
    where a.id = ${messageId}
    order by q.created_at desc limit 1`);
  return res.rows[0]?.content ?? null;
}

/**
 * Conferma di chi ha proposto la correzione. Con write sul concept, e se la correzione non contraddice
 * documenti ancora validi sulla sola base di una nota, si pubblica; altrimenti va nella coda di revisione
 * dei responsabili, con le due versioni affiancate.
 */
export async function submitCorrection(
  tx: Tx,
  input: { userId: string; correctionId: string; embeddingFor?: EmbeddingFor },
): Promise<CorrectionResult> {
  const c = await visibleCorrection(tx, input.userId, input.correctionId);
  if (!c || c.proposedBy !== input.userId) return { status: "not_found" };
  if (c.status !== "pending") return { status: "invalid_state", current: c.status };
  const [k] = await tx.select().from(concept).where(eq(concept.id, c.conceptId));
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  const canWrite = resolver.check(input.userId, conceptWriteResource(k!), "write").allowed;
  const needsReview = !canWrite || (c.sourceType === "note" && c.conflicts.length > 0);
  if (!needsReview) return publish(tx, c, input.userId, undefined, input.embeddingFor);

  await tx.update(conceptCorrection).set({ status: "in_review" }).where(eq(conceptCorrection.id, c.id));
  const reviewers = (await conceptEditors(tx, c.conceptId)).filter((u) => u !== input.userId);
  await notify(tx, reviewers, {
    kind: "correction.review_requested",
    title: `Correzione da rivedere: ${k!.title ?? k!.path}`,
    body: c.comment.slice(0, 500),
    resourceType: "correction",
    resourceId: c.id,
    spaceId: k!.spaceId,
  });
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: "correction.submitted",
    resourceType: "concept",
    resourceId: c.conceptId,
    details: { correctionId: c.id, reason: canWrite ? "contradicts_valid_document" : "read_only" },
  });
  return { status: "in_review", reviewers: reviewers.length };
}

/**
 * Decisione di un responsabile (write sul concept) su una correzione in revisione. Chi l'ha proposta non
 * può approvarla da solo, salvo owner e admin dell'organizzazione.
 */
export async function decideCorrection(
  tx: Tx,
  input: { userId: string; correctionId: string; decision: "approve" | "reject"; note?: string; embeddingFor?: EmbeddingFor },
): Promise<CorrectionResult> {
  const c = await visibleCorrection(tx, input.userId, input.correctionId);
  if (!c) return { status: "not_found" };
  const [k] = await tx.select().from(concept).where(eq(concept.id, c.conceptId));
  // chi ha proposto può ritirare la propria proposta, finché non è decisa
  const withdraw = input.decision === "reject" && c.proposedBy === input.userId && (c.status === "pending" || c.status === "in_review");
  if (!withdraw) {
    const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
    if (!resolver.check(input.userId, conceptWriteResource(k!), "write").allowed) {
      return c.proposedBy === input.userId ? { status: "forbidden", message: "serve il permesso write sul concept" } : { status: "not_found" };
    }
    if (c.status !== "in_review") return { status: "invalid_state", current: c.status };
    if (input.decision === "approve" && c.proposedBy === input.userId && !(await isOrgAdmin(tx, input.userId))) {
      return { status: "forbidden", message: "una correzione in revisione va approvata da un altro responsabile" };
    }
  }
  if (input.decision === "approve") return publish(tx, c, input.userId, input.note, input.embeddingFor);

  await tx
    .update(conceptCorrection)
    .set({ status: "rejected", decidedBy: input.userId, decidedAt: new Date(), decisionNote: input.note ?? null })
    .where(eq(conceptCorrection.id, c.id));
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: withdraw ? "correction.withdrawn" : "correction.rejected",
    resourceType: "concept",
    resourceId: c.conceptId,
    details: { correctionId: c.id, note: input.note },
  });
  if (!withdraw) {
    await notify(tx, [c.proposedBy], {
      kind: "correction.rejected",
      title: `La tua correzione di "${k!.title ?? k!.path}" non è stata accettata`,
      body: input.note ?? null,
      resourceType: "concept",
      resourceId: k!.id,
      spaceId: k!.spaceId,
    });
  }
  return { status: "rejected" };
}

/** Casi del set di test sulle risposte nati dalle correzioni (per esportarli nella suite di valutazione). */
export async function listAnswerTestCases(tx: Tx, options: { conceptIds?: readonly string[] } = {}) {
  return tx
    .select()
    .from(answerTestCase)
    .where(options.conceptIds ? (options.conceptIds.length ? inArray(answerTestCase.conceptId, [...options.conceptIds]) : sql`false`) : undefined)
    .orderBy(desc(answerTestCase.createdAt));
}

export type { SbLocator };

/** Chunk di un documento leggibile dall'utente (per scegliere i passaggi che sostengono una correzione). */
export async function documentChunksForUser(tx: Tx, userId: string, documentId: string) {
  const res = await tx.execute<{ id: string; ordinal: number; content: string; heading_path: string[]; locator: SbLocator }>(sql`
    select c.id, c.ordinal, c.content, c.heading_path, c.locator
    from chunk c
    join effective_read er on er.document_id = c.document_id and er.user_id = ${userId}
    where c.document_id = ${documentId}
    order by c.ordinal`);
  return res.rows.map((r) => ({ id: r.id, ordinal: r.ordinal, content: r.content, headingPath: r.heading_path, locator: r.locator }));
}
