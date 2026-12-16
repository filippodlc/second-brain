import { and, eq, inArray, sql } from "drizzle-orm";
import { PermissionResolver, type ResourceRef } from "@sb/permissions";
import type { OkfFrontmatter, OkfStamp, SbLocator, VerificationStatus } from "@sb/shared";
import { currentOrgId, type Tx } from "../client.ts";
import { chunk, claimCheck, concept, conceptSource, conceptVersion, document, effectiveRead } from "../schema.ts";
import { audit } from "./audit.ts";
import { appendChangeLog } from "./notifications.ts";
import { loadOrgSnapshot } from "./permissions.ts";
import { isVerified } from "./search.ts";

// ---------------------------------------------------------------------------
// Caricamento di un concept da verificare
// ---------------------------------------------------------------------------

export interface VerificationSource {
  sourceKey: string;
  kind: "document" | "note";
  locator: SbLocator;
  /** Hash del documento letto in generazione. */
  documentHash: string | null;
  noteText: string | null;
  document: null | {
    id: string;
    name: string;
    spaceId: string;
    /** Hash attuale: se diverso da documentHash la citazione va riverificata sul nuovo testo. */
    contentHash: string;
    status: string;
    readers: string[];
  };
  /** Passaggio indicato dal locator, con un margine di contesto (chunk precedente e successivo). */
  passage: null | { chunkId: string; text: string; before: string; after: string };
}

export interface ConceptForVerification {
  conceptId: string;
  version: number;
  spaceId: string;
  path: string;
  title: string | null;
  frontmatter: OkfFrontmatter;
  body: string;
  sources: VerificationSource[];
  /** Utenti che leggono lo space del concept: il pubblico a cui il concept è destinato. */
  spaceReaders: string[];
}

/** Ordinale del chunk dalla chiave della fonte generata in indicizzazione (<doc>-c<N>). */
const ordinalFromKey = (key: string) => {
  const m = key.match(/-c(\d+)$/);
  return m ? Number(m[1]) : null;
};

/** Versione corrente di un concept con fonti, documenti, lettori e passaggi citati. */
export async function loadConceptForVerification(tx: Tx, conceptId: string): Promise<ConceptForVerification | null> {
  const [c] = await tx
    .select({
      id: concept.id,
      spaceId: concept.spaceId,
      path: concept.path,
      title: concept.title,
      version: concept.currentVersion,
      frontmatter: conceptVersion.frontmatter,
      body: conceptVersion.body,
    })
    .from(concept)
    .innerJoin(conceptVersion, and(eq(conceptVersion.conceptId, concept.id), eq(conceptVersion.version, concept.currentVersion)))
    .where(eq(concept.id, conceptId));
  if (!c) return null;

  const srcs = await tx
    .select()
    .from(conceptSource)
    .where(and(eq(conceptSource.conceptId, conceptId), eq(conceptSource.conceptVersion, c.version)));
  const docIds = [...new Set(srcs.flatMap((s) => (s.documentId ? [s.documentId] : [])))];
  const docs = docIds.length
    ? await tx
        .select({ id: document.id, name: document.name, spaceId: document.spaceId, contentHash: document.contentHash, status: document.status })
        .from(document)
        .where(inArray(document.id, docIds))
    : [];
  const readers = docIds.length
    ? await tx
        .select({ documentId: effectiveRead.documentId, userId: effectiveRead.userId })
        .from(effectiveRead)
        .where(inArray(effectiveRead.documentId, docIds))
    : [];
  const chunks = docIds.length
    ? await tx
        .select({ id: chunk.id, documentId: chunk.documentId, ordinal: chunk.ordinal, content: chunk.content, locator: chunk.locator })
        .from(chunk)
        .where(inArray(chunk.documentId, docIds))
        .orderBy(chunk.documentId, chunk.ordinal)
    : [];

  const sources: VerificationSource[] = srcs.map((s) => {
    const d = docs.find((x) => x.id === s.documentId);
    const own = chunks.filter((x) => x.documentId === s.documentId);
    const loc = s.locator;
    const byOffset =
      loc.start !== undefined && loc.end !== undefined
        ? (own.find((x) => x.locator.start === loc.start && x.locator.end === loc.end) ??
          own.find((x) => x.locator.start !== undefined && x.locator.end !== undefined && x.locator.start < loc.end! && loc.start! < x.locator.end))
        : undefined;
    const ord = ordinalFromKey(s.sourceKey);
    const hit = byOffset ?? (ord !== null ? own.find((x) => x.ordinal === ord) : undefined);
    const neighbor = (delta: number) => (hit ? (own.find((x) => x.ordinal === hit.ordinal + delta)?.content ?? "") : "");
    return {
      sourceKey: s.sourceKey,
      kind: s.kind,
      locator: loc,
      documentHash: s.documentHash,
      noteText: s.noteText,
      document: d
        ? { ...d, readers: readers.filter((r) => r.documentId === d.id).map((r) => r.userId) }
        : null,
      passage: hit ? { chunkId: hit.id, text: hit.content, before: neighbor(-1), after: neighbor(1) } : null,
    };
  });

  return {
    conceptId: c.id,
    version: c.version,
    spaceId: c.spaceId,
    path: c.path,
    title: c.title,
    frontmatter: c.frontmatter,
    body: c.body,
    sources,
    spaceReaders: await spaceReaders(tx, c.spaceId),
  };
}

/** Utenti attivi con permesso read sullo space (ruolo, ACL o visibilità organization). */
export async function spaceReaders(tx: Tx, spaceId: string): Promise<string[]> {
  const snapshot = await loadOrgSnapshot(tx);
  const resolver = new PermissionResolver(snapshot);
  return snapshot.users
    .filter((u) => u.active && resolver.check(u.id, { type: "space", id: spaceId }, "read").allowed)
    .map((u) => u.id);
}

// ---------------------------------------------------------------------------
// Esiti e aggregazione
// ---------------------------------------------------------------------------

export interface ClaimCheckInput {
  claimIndex: number;
  claim: string;
  sourceKey: string;
  outcome: VerificationStatus;
  reason: string;
  signals: Record<string, unknown>;
  evidence?: string | null;
}

/** Ordine di gravità: l'esito di una fonte è il peggiore tra quelli delle sue affermazioni non confermate. */
const SEVERITY: Record<VerificationStatus, number> = {
  rejected: 3,
  in_review: 2,
  unverified: 1,
  machine_confirmed: 0,
  human_reviewed: 0,
};

const CONFIRMED: ReadonlySet<VerificationStatus> = new Set(["machine_confirmed", "human_reviewed"]);

export const FACTCHECK_ACTOR = "process:factcheck";

/**
 * Salva gli esiti della verifica di una versione e aggiorna fonti e concept. Se nel frattempo il concept
 * ha una nuova versione, il risultato si scarta (la nuova versione avrà la sua verifica).
 */
export async function saveClaimChecks(
  tx: Tx,
  input: { conceptId: string; version: number; checkedBy: string; checks: readonly ClaimCheckInput[] },
): Promise<{ superseded: true } | { superseded: false; summary: VerificationSummary }> {
  const orgId = await currentOrgId(tx);
  const [c] = await tx.select().from(concept).where(eq(concept.id, input.conceptId)).for("update");
  if (!c || c.currentVersion !== input.version) return { superseded: true };

  // una nuova verifica della stessa versione sostituisce la precedente, ma non le decisioni umane
  const reviewed = await tx
    .select({ claimIndex: claimCheck.claimIndex, sourceKey: claimCheck.sourceKey })
    .from(claimCheck)
    .where(and(eq(claimCheck.conceptId, c.id), eq(claimCheck.conceptVersion, input.version), sql`${claimCheck.reviewedBy} is not null`));
  const keep = new Set(reviewed.map((r) => `${r.claimIndex}|${r.sourceKey}`));
  await tx
    .delete(claimCheck)
    .where(and(eq(claimCheck.conceptId, c.id), eq(claimCheck.conceptVersion, input.version), sql`${claimCheck.reviewedBy} is null`));
  const rows = input.checks.filter((ch) => !keep.has(`${ch.claimIndex}|${ch.sourceKey}`));
  if (rows.length) {
    await tx.insert(claimCheck).values(
      rows.map((ch) => ({
        orgId,
        conceptId: c.id,
        conceptVersion: input.version,
        claimIndex: ch.claimIndex,
        claim: ch.claim,
        sourceKey: ch.sourceKey,
        outcome: ch.outcome,
        reason: ch.reason,
        signals: ch.signals,
        evidence: ch.evidence ?? null,
        checkedBy: input.checkedBy,
      })),
    );
  }
  const summary = await applyVerification(tx, c.id, input.version);
  await appendChangeLog(tx, {
    spaceId: c.spaceId,
    conceptId: c.id,
    conceptPath: c.path,
    action: "verificato",
    actor: FACTCHECK_ACTOR,
    summary: `versione ${input.version}: ${summary.claims} affermazioni, ${
      summary.verified ? "tutte confermate" : summary.demoted ? "citazioni rifiutate, torna draft" : "verifica incompleta"
    }`,
  });
  await audit(tx, {
    actor: FACTCHECK_ACTOR,
    action: "concept.factchecked",
    resourceType: "concept",
    resourceId: c.id,
    details: { version: input.version, ...summary },
  });
  return { superseded: false, summary };
}

export interface VerificationSummary {
  claims: number;
  outcomes: Partial<Record<VerificationStatus, number>>;
  /** Il concept ha ora un timbro verified valido. */
  verified: boolean;
  /** Il concept è tornato draft per una citazione rifiutata. */
  demoted: boolean;
}

/**
 * Ricalcola lo stato delle fonti e del concept dalla tabella claim_check:
 * - ogni fonte prende l'esito peggiore delle sue affermazioni;
 * - se tutte le affermazioni sono confermate (da macchina o da un revisore) il frontmatter riceve i timbri
 *   verified, altrimenti li perde;
 * - una citazione rifiutata riporta il concept a status draft.
 * Il frontmatter della versione corrente si aggiorna sul posto: verified e status descrivono la verifica di
 * quella versione, non ne cambiano il contenuto.
 */
export async function applyVerification(tx: Tx, conceptId: string, version: number): Promise<VerificationSummary> {
  const checks = await tx
    .select()
    .from(claimCheck)
    .where(and(eq(claimCheck.conceptId, conceptId), eq(claimCheck.conceptVersion, version)));
  const now = new Date();

  const bySource = new Map<string, typeof checks>();
  for (const ch of checks) {
    if (!bySource.has(ch.sourceKey)) bySource.set(ch.sourceKey, []);
    bySource.get(ch.sourceKey)!.push(ch);
  }
  const sources = await tx
    .select()
    .from(conceptSource)
    .where(and(eq(conceptSource.conceptId, conceptId), eq(conceptSource.conceptVersion, version)));
  for (const s of sources) {
    const own = bySource.get(s.sourceKey) ?? [];
    const open = own.filter((ch) => !CONFIRMED.has(ch.outcome));
    const human = own.find((ch) => ch.outcome === "human_reviewed");
    const status: VerificationStatus = !own.length
      ? "unverified"
      : open.length
        ? open.reduce<VerificationStatus>((acc, ch) => (SEVERITY[ch.outcome] > SEVERITY[acc] ? ch.outcome : acc), "unverified")
        : human
          ? "human_reviewed"
          : "machine_confirmed";
    await tx
      .update(conceptSource)
      .set({
        verificationStatus: status,
        verifiedBy: CONFIRMED.has(status) ? (human ? `human:${human.reviewedBy}` : FACTCHECK_ACTOR) : null,
        verifiedAt: CONFIRMED.has(status) ? now : null,
      })
      .where(eq(conceptSource.id, s.id));
  }

  const outcomes: Partial<Record<VerificationStatus, number>> = {};
  for (const ch of checks) outcomes[ch.outcome] = (outcomes[ch.outcome] ?? 0) + 1;
  const allConfirmed = checks.length > 0 && checks.every((ch) => CONFIRMED.has(ch.outcome));
  const anyRejected = checks.some((ch) => ch.outcome === "rejected");

  const [v] = await tx
    .select({ id: conceptVersion.id, frontmatter: conceptVersion.frontmatter })
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, conceptId), eq(conceptVersion.version, version)));
  const fm: OkfFrontmatter = { ...v!.frontmatter };
  if (allConfirmed) {
    const humans = [...new Set(checks.flatMap((ch) => (ch.reviewedBy && ch.outcome === "human_reviewed" ? [ch.reviewedBy] : [])))];
    const machine = checks.some((ch) => ch.outcome === "machine_confirmed");
    const stamps: OkfStamp[] = [
      ...(machine ? [{ by: FACTCHECK_ACTOR, at: now.toISOString() }] : []),
      ...humans.map((id) => ({ by: `human:${id}`, at: now.toISOString() })),
    ];
    fm.verified = stamps.length === 1 ? stamps[0] : stamps;
  } else {
    delete fm.verified;
  }
  const demoted = anyRejected && fm.status !== "draft" && fm.status !== "deprecated";
  if (demoted) fm.status = "draft";
  await tx.update(conceptVersion).set({ frontmatter: fm }).where(eq(conceptVersion.id, v!.id));
  if (demoted) await tx.update(concept).set({ status: "draft" }).where(eq(concept.id, conceptId));

  if (anyRejected) {
    await audit(tx, {
      actor: FACTCHECK_ACTOR,
      action: "concept.claim_rejected",
      resourceType: "concept",
      resourceId: conceptId,
      details: {
        version,
        claims: checks.filter((ch) => ch.outcome === "rejected").map((ch) => ({ index: ch.claimIndex, sourceKey: ch.sourceKey, reason: ch.reason })),
      },
    });
  }
  return { claims: checks.length, outcomes, verified: allConfirmed && isVerified(fm), demoted };
}

// ---------------------------------------------------------------------------
// Revisione umana
// ---------------------------------------------------------------------------

/** Risorsa su cui serve il permesso write per rivedere un concept: la sua cartella, o lo space. */
const conceptResource = (c: { spaceId: string; folderId: string | null }): ResourceRef =>
  c.folderId ? { type: "folder", id: c.folderId } : { type: "space", id: c.spaceId };

/**
 * Coda di revisione: affermazioni in_review della versione corrente dei concept che l'utente può vedere
 * (legge tutte le fonti) e modificare (write sulla cartella o sullo space del concept).
 */
export async function listReviewQueue(tx: Tx, userId: string, options: { limit?: number } = {}) {
  const rows = await tx.execute<{
    id: string;
    concept_id: string;
    concept_version: number;
    space_id: string;
    folder_id: string | null;
    path: string;
    title: string | null;
    claim_index: number;
    claim: string;
    source_key: string;
    reason: string;
    evidence: string | null;
    signals: Record<string, unknown>;
    created_at: Date;
  }>(sql`
    select cc.id, cc.concept_id, cc.concept_version, k.space_id, k.folder_id, k.path, k.title,
      cc.claim_index, cc.claim, cc.source_key, cc.reason, cc.evidence, cc.signals, cc.created_at
    from claim_check cc
    join concept k on k.id = cc.concept_id and k.current_version = cc.concept_version
    where cc.outcome = 'in_review'
      and not exists (
        select 1 from concept_source cs
        where cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document'
          and not exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = cs.document_id))
    order by cc.created_at, cc.concept_id, cc.claim_index
    limit ${options.limit ?? 200}`);
  if (!rows.rows.length) return [];
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  return rows.rows
    .filter((r) => resolver.check(userId, conceptResource({ spaceId: r.space_id, folderId: r.folder_id }), "write").allowed)
    .map((r) => ({
      id: r.id,
      conceptId: r.concept_id,
      conceptVersion: r.concept_version,
      path: r.path,
      title: r.title,
      claimIndex: r.claim_index,
      claim: r.claim,
      sourceKey: r.source_key,
      reason: r.reason,
      evidence: r.evidence,
      signals: r.signals,
      createdAt: r.created_at,
    }));
}

export type ReviewResult =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "stale" }
  | { status: "done"; outcome: VerificationStatus; summary: VerificationSummary };

/**
 * Decisione di un revisore su un'affermazione in revisione: approvata (human_reviewed) o rifiutata.
 * Serve il permesso write sul concept; una decisione su una versione superata non vale.
 */
export async function reviewClaim(
  tx: Tx,
  input: { userId: string; claimId: string; decision: "approve" | "reject"; note?: string },
): Promise<ReviewResult> {
  const [ch] = await tx.select().from(claimCheck).where(eq(claimCheck.id, input.claimId)).for("update");
  if (!ch) return { status: "not_found" };
  const [c] = await tx.select().from(concept).where(eq(concept.id, ch.conceptId)).for("update");
  if (!c) return { status: "not_found" };
  // chi non vede il concept non deve sapere che esiste
  const hidden = await tx.execute(sql`
    select 1 from concept_source cs
    where cs.concept_id = ${c.id} and cs.concept_version = ${c.currentVersion} and cs.kind = 'document'
      and not exists (select 1 from effective_read er where er.user_id = ${input.userId} and er.document_id = cs.document_id)
    limit 1`);
  if (hidden.rows.length) return { status: "not_found" };
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  if (!resolver.check(input.userId, conceptResource(c), "write").allowed) return { status: "forbidden" };
  if (c.currentVersion !== ch.conceptVersion || ch.outcome !== "in_review") return { status: "stale" };

  const outcome: VerificationStatus = input.decision === "approve" ? "human_reviewed" : "rejected";
  await tx
    .update(claimCheck)
    .set({ outcome, reviewedBy: input.userId, reviewedAt: new Date(), reviewNote: input.note ?? null })
    .where(eq(claimCheck.id, ch.id));
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: input.decision === "approve" ? "claim.approved" : "claim.rejected",
    resourceType: "concept",
    resourceId: c.id,
    details: { claimId: ch.id, version: ch.conceptVersion, claimIndex: ch.claimIndex, sourceKey: ch.sourceKey, note: input.note },
  });
  const summary = await applyVerification(tx, c.id, ch.conceptVersion);
  return { status: "done", outcome, summary };
}

/** Esiti delle affermazioni della versione corrente di un concept (per l'interfaccia e i test). */
export async function listClaimChecks(tx: Tx, conceptId: string) {
  return tx
    .select()
    .from(claimCheck)
    .innerJoin(concept, and(eq(concept.id, claimCheck.conceptId), eq(concept.currentVersion, claimCheck.conceptVersion)))
    .where(eq(claimCheck.conceptId, conceptId))
    .orderBy(claimCheck.claimIndex, claimCheck.sourceKey)
    .then((rows) => rows.map((r) => r.claim_check));
}
