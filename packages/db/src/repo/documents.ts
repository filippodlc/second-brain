import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { currentOrgId, type Tx } from "../client.ts";
import { document, effectiveRead } from "../schema.ts";
import { audit } from "./audit.ts";
import { refreshEffectiveRead } from "./permissions.ts";
import { nameScopeFolders } from "./split.ts";

/** Condizione "nella cartella indicata o in una delle sottocartelle create dalla sua divisione automatica". */
async function inNameScope(tx: Tx, spaceId: string, folderId: string | null) {
  const scope = await nameScopeFolders(tx, spaceId, folderId);
  const ids = scope.filter((id): id is string => id !== null);
  return and(
    eq(document.spaceId, spaceId),
    scope.includes(null) ? or(isNull(document.folderId), ids.length ? inArray(document.folderId, ids) : undefined) : inArray(document.folderId, ids),
  );
}

export interface DocumentVersionInput {
  /** id del documento: quello esistente con lo stesso nome nella cartella, o uno nuovo generato dal chiamante. */
  id: string;
  spaceId: string;
  folderId?: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  contentHash: string;
  storageKey: string;
  /** Utente che carica il file. */
  userId: string;
}

export type UpsertOutcome = "created" | "updated" | "unchanged";

/**
 * Documento con lo stesso nome nella stessa cartella (o alla radice dello space), se esiste. Vale anche per i
 * documenti spostati dalla divisione automatica della cartella nelle sue sottocartelle.
 */
export async function findDocumentByName(tx: Tx, spaceId: string, folderId: string | null, name: string) {
  const [d] = await tx
    .select()
    .from(document)
    .where(and(await inNameScope(tx, spaceId, folderId), eq(document.name, name)))
    .orderBy(sql`${document.folderId} is not distinct from ${folderId} desc`)
    .limit(1);
  return d ?? null;
}

/**
 * Inserimento o aggiornamento di un documento. Un file con lo stesso nome nella stessa cartella (o in una
 * sottocartella creata dalla sua divisione automatica) è una nuova versione: se l'hash non cambia non succede nulla, altrimenti il documento torna in coda per l'indicizzazione.
 * Un documento nuovo aggiorna subito i permessi effettivi.
 */
export async function upsertDocumentVersion(
  tx: Tx,
  input: DocumentVersionInput,
): Promise<{ document: typeof document.$inferSelect; outcome: UpsertOutcome }> {
  const orgId = await currentOrgId(tx);
  const folderId = input.folderId ?? null;
  const [existing] = await tx
    .select()
    .from(document)
    .where(and(await inNameScope(tx, input.spaceId, folderId), eq(document.name, input.name)))
    .orderBy(sql`${document.folderId} is not distinct from ${folderId} desc`)
    .limit(1)
    .for("update");

  if (existing) {
    if (existing.id !== input.id) throw new Error(`id del documento incoerente per ${input.name}`);
    if (existing.contentHash === input.contentHash) return { document: existing, outcome: "unchanged" };
    const [updated] = await tx
      .update(document)
      .set({
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        contentHash: input.contentHash,
        storageKey: input.storageKey,
        status: "queued",
        error: null,
        revision: sql`${document.revision} + 1`,
      })
      .where(eq(document.id, existing.id))
      .returning();
    await audit(tx, {
      actor: `human:${input.userId}`,
      action: "document.update",
      resourceType: "document",
      resourceId: existing.id,
      details: { previousHash: existing.contentHash, contentHash: input.contentHash, revision: updated!.revision },
    });
    return { document: updated!, outcome: "updated" };
  }

  const [created] = await tx
    .insert(document)
    .values({
      id: input.id,
      orgId,
      spaceId: input.spaceId,
      folderId,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      contentHash: input.contentHash,
      storageKey: input.storageKey,
      createdBy: input.userId,
    })
    .returning();
  await refreshEffectiveRead(tx, { documentIds: [created!.id] });
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: "document.create",
    resourceType: "document",
    resourceId: created!.id,
    details: { name: input.name, contentHash: input.contentHash },
  });
  return { document: created!, outcome: "created" };
}

/** Documento con stato e riassunto, se l'utente può leggerlo. */
export async function getDocumentForUser(tx: Tx, userId: string, documentId: string) {
  const [d] = await tx
    .select({
      id: document.id,
      spaceId: document.spaceId,
      folderId: document.folderId,
      name: document.name,
      mimeType: document.mimeType,
      sizeBytes: document.sizeBytes,
      status: document.status,
      error: document.error,
      revision: document.revision,
      summary: document.summary,
      indexedAt: document.indexedAt,
      updatedAt: document.updatedAt,
    })
    .from(document)
    .innerJoin(effectiveRead, and(eq(effectiveRead.documentId, document.id), eq(effectiveRead.userId, userId)))
    .where(eq(document.id, documentId));
  return d ?? null;
}
