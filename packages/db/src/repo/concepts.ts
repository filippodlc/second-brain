import { and, eq, inArray, sql } from "drizzle-orm";
import { okfFrontmatterSchema, type OkfFrontmatter, type SbLocator } from "@sb/shared";
import { currentOrgId, type Tx } from "../client.ts";
import { concept, conceptSource, conceptVersion, document, effectiveRead } from "../schema.ts";

export class ConceptConflictError extends Error {
  constructor(
    readonly conceptId: string,
    readonly expectedVersion: number,
  ) {
    super(`il concept ${conceptId} non è più alla versione ${expectedVersion}`);
    this.name = "ConceptConflictError";
  }
}

export class HumanEditedConceptError extends Error {
  constructor(readonly conceptId: string) {
    super(`il concept ${conceptId} è stato corretto a mano: la rigenerazione deve proporre una differenza`);
    this.name = "HumanEditedConceptError";
  }
}

export class InvalidConceptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidConceptError";
  }
}

export type ConceptSourceInput =
  | { sourceKey: string; kind?: "document"; documentId: string; locator?: SbLocator }
  | { sourceKey: string; kind: "note"; noteText: string; noteAuthorId: string; locator?: SbLocator };

export interface ConceptContentInput {
  frontmatter: OkfFrontmatter;
  body: string;
  /** Attore OKF: <producer>/<version> per gli agenti, human:<id> per le persone. */
  generatedBy: string;
  promptVersion?: string;
  changeNote?: string;
  sources: readonly ConceptSourceInput[];
  /** Embedding di titolo, descrizione e corpo, per la ricerca vettoriale sui concept. */
  embedding?: number[];
  embeddingModel?: string;
}

export interface CreateConceptInput extends ConceptContentInput {
  spaceId: string;
  folderId?: string | null;
  path: string;
}

const isHuman = (actor: string) => actor.startsWith("human:");

function validateContent(input: ConceptContentInput): OkfFrontmatter {
  const parsed = okfFrontmatterSchema.safeParse(input.frontmatter);
  if (!parsed.success) throw new InvalidConceptError(`frontmatter OKF non valido: ${parsed.error.message}`);
  const fmKeys = new Set((parsed.data.sources ?? []).map((s) => s.id));
  const inKeys = new Set(input.sources.map((s) => s.sourceKey));
  if (inKeys.size !== input.sources.length) throw new InvalidConceptError("sourceKey duplicata");
  const missing = [...fmKeys].filter((k) => !inKeys.has(k));
  const extra = [...inKeys].filter((k) => !fmKeys.has(k));
  if (missing.length || extra.length) {
    throw new InvalidConceptError(
      `fonti incoerenti con il frontmatter (mancanti: ${missing.join(", ") || "-"}; in più: ${extra.join(", ") || "-"})`,
    );
  }
  return parsed.data;
}

async function insertVersion(
  tx: Tx,
  orgId: string,
  conceptId: string,
  version: number,
  frontmatter: OkfFrontmatter,
  input: ConceptContentInput,
) {
  await tx.insert(conceptVersion).values({
    orgId,
    conceptId,
    version,
    frontmatter,
    body: input.body,
    generatedBy: input.generatedBy,
    promptVersion: input.promptVersion,
    changeNote: input.changeNote,
    embedding: input.embedding ?? null,
    embeddingModel: input.embedding ? (input.embeddingModel ?? null) : null,
  });

  const docIds = input.sources.flatMap((s) => (s.kind === "note" ? [] : [s.documentId]));
  const docs = docIds.length
    ? await tx
        .select({ id: document.id, spaceId: document.spaceId, contentHash: document.contentHash })
        .from(document)
        .where(inArray(document.id, docIds))
    : [];
  const byId = new Map(docs.map((d) => [d.id, d]));

  if (input.sources.length === 0) return;
  await tx.insert(conceptSource).values(
    input.sources.map((s) => {
      if (s.kind === "note") {
        return {
          orgId,
          conceptId,
          conceptVersion: version,
          sourceKey: s.sourceKey,
          kind: "note" as const,
          noteText: s.noteText,
          noteAuthorId: s.noteAuthorId,
          locator: s.locator ?? {},
        };
      }
      const d = byId.get(s.documentId);
      if (!d) throw new InvalidConceptError(`documento sorgente inesistente: ${s.documentId}`);
      return {
        orgId,
        conceptId,
        conceptVersion: version,
        sourceKey: s.sourceKey,
        kind: "document" as const,
        documentId: d.id,
        documentHash: d.contentHash,
        locator: s.locator ?? {},
      };
    }),
  );
}

export async function createConcept(tx: Tx, input: CreateConceptInput) {
  const frontmatter = validateContent(input);
  const orgId = await currentOrgId(tx);
  const [row] = await tx
    .insert(concept)
    .values({
      orgId,
      spaceId: input.spaceId,
      folderId: input.folderId ?? null,
      path: input.path,
      type: frontmatter.type,
      title: frontmatter.title ?? null,
      status: frontmatter.status ?? "draft",
      currentVersion: 1,
      humanEdited: isHuman(input.generatedBy),
    })
    .returning();
  await insertVersion(tx, orgId, row!.id, 1, frontmatter, input);
  return row!;
}

/**
 * Crea una nuova versione con controllo ottimistico: fallisce con ConceptConflictError se nel frattempo
 * qualcun altro ha pubblicato una versione. Una rigenerazione automatica non può sovrascrivere un concept
 * corretto a mano (HumanEditedConceptError), salvo `overrideHumanEdit`.
 */
export async function updateConcept(
  tx: Tx,
  conceptId: string,
  expectedVersion: number,
  input: ConceptContentInput & { overrideHumanEdit?: boolean },
) {
  const frontmatter = validateContent(input);
  const orgId = await currentOrgId(tx);
  const human = isHuman(input.generatedBy);

  const [row] = await tx
    .update(concept)
    .set({
      currentVersion: sql`${concept.currentVersion} + 1`,
      type: frontmatter.type,
      title: frontmatter.title ?? null,
      status: frontmatter.status ?? "draft",
      humanEdited: human ? true : sql`${concept.humanEdited}`,
      // una nuova versione riparte con la propria scadenza
      staleSince: null,
    })
    .where(
      and(
        eq(concept.id, conceptId),
        eq(concept.currentVersion, expectedVersion),
        human || input.overrideHumanEdit ? undefined : eq(concept.humanEdited, false),
      ),
    )
    .returning();

  if (!row) {
    const [existing] = await tx
      .select({ currentVersion: concept.currentVersion, humanEdited: concept.humanEdited })
      .from(concept)
      .where(eq(concept.id, conceptId));
    if (existing && existing.currentVersion === expectedVersion && existing.humanEdited) {
      throw new HumanEditedConceptError(conceptId);
    }
    throw new ConceptConflictError(conceptId, expectedVersion);
  }
  await insertVersion(tx, orgId, conceptId, row.currentVersion, frontmatter, input);
  return row;
}

/**
 * Concept visibili a un utente: la versione corrente deve avere almeno una fonte documento
 * e l'utente deve poter leggere tutte le sue fonti documento. Se ne manca anche una, il concept è nascosto.
 */
export async function listVisibleConcepts(
  tx: Tx,
  userId: string,
  options: { spaceId?: string; conceptId?: string } = {},
) {
  return tx
    .select({
      id: concept.id,
      spaceId: concept.spaceId,
      path: concept.path,
      type: concept.type,
      title: concept.title,
      status: concept.status,
      currentVersion: concept.currentVersion,
      humanEdited: concept.humanEdited,
      staleSince: concept.staleSince,
    })
    .from(concept)
    .where(
      and(
        options.spaceId ? eq(concept.spaceId, options.spaceId) : undefined,
        options.conceptId ? eq(concept.id, options.conceptId) : undefined,
        sql`exists (
          select 1 from ${conceptSource} cs
          where cs.concept_id = ${concept.id}
            and cs.concept_version = ${concept.currentVersion}
            and cs.kind = 'document')`,
        sql`not exists (
          select 1 from ${conceptSource} cs
          where cs.concept_id = ${concept.id}
            and cs.concept_version = ${concept.currentVersion}
            and cs.kind = 'document'
            and not exists (
              select 1 from ${effectiveRead} er
              where er.user_id = ${userId} and er.document_id = cs.document_id))`,
      ),
    )
    .orderBy(concept.path);
}

/** Versione corrente di un concept con le sue fonti, se l'utente può vederlo. */
export async function getConceptForUser(tx: Tx, userId: string, conceptId: string) {
  const [c] = await listVisibleConcepts(tx, userId, { conceptId });
  if (!c) return null;
  const [version] = await tx
    .select()
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, conceptId), eq(conceptVersion.version, c.currentVersion)));
  const sources = await tx
    .select()
    .from(conceptSource)
    .where(and(eq(conceptSource.conceptId, conceptId), eq(conceptSource.conceptVersion, c.currentVersion)));
  return { ...c, frontmatter: version!.frontmatter, body: version!.body, sources };
}
