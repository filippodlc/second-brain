import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { currentOrgId, type Tx } from "../client.ts";
import { concept, conceptSource, document, folder } from "../schema.ts";
import { audit } from "./audit.ts";
import { appendChangeLog } from "./notifications.ts";
import { refreshEffectiveRead } from "./permissions.ts";

// ---------------------------------------------------------------------------
// Divisione automatica delle cartelle grandi
// ---------------------------------------------------------------------------

const folderWhere = (spaceId: string, folderId: string | null) =>
  and(eq(document.spaceId, spaceId), folderId ? eq(document.folderId, folderId) : isNull(document.folderId));

/** Figli diretti di una cartella (o della radice dello space): documenti e sottocartelle. */
export async function folderChildCount(tx: Tx, spaceId: string, folderId: string | null): Promise<{ documents: number; folders: number }> {
  const res = await tx.execute<{ documents: number; folders: number }>(sql`
    select
      (select count(*)::int from document d where d.space_id = ${spaceId}
        and ${folderId ? sql`d.folder_id = ${folderId}` : sql`d.folder_id is null`}) as documents,
      (select count(*)::int from folder f where f.space_id = ${spaceId}
        and ${folderId ? sql`f.parent_id = ${folderId}` : sql`f.parent_id is null`}) as folders`);
  return res.rows[0]!;
}

/**
 * Cartelle in cui cercare un documento per nome: la cartella indicata e le sottocartelle create dalla sua
 * divisione automatica (anche a più livelli). Così un caricamento con lo stesso nome resta un aggiornamento
 * anche dopo che il documento è stato spostato in una sottocartella per argomento.
 */
export async function nameScopeFolders(tx: Tx, spaceId: string, folderId: string | null): Promise<Array<string | null>> {
  const res = await tx.execute<{ id: string }>(sql`
    with recursive auto(id) as (
      select f.id from folder f
      where f.space_id = ${spaceId} and f.origin = 'auto_split'
        and ${folderId ? sql`f.parent_id = ${folderId}` : sql`f.parent_id is null`}
      union all
      select f.id from folder f join auto a on f.parent_id = a.id where f.origin = 'auto_split'
    )
    select id from auto`);
  return [folderId, ...res.rows.map((r) => r.id)];
}

export interface SplitDocument {
  id: string;
  name: string;
  summary: string | null;
  status: string;
  /** Media degli embedding dei chunk: la posizione del documento nello spazio degli argomenti. */
  embedding: number[] | null;
}

export interface SplitInputs {
  folderName: string | null;
  spaceName: string;
  documents: SplitDocument[];
  /** Sottocartelle già create da una divisione precedente, con il centro dei loro documenti. */
  autoFolders: Array<{ id: string; name: string; documents: number; centroid: number[] | null }>;
  /** Tutte le sottocartelle dirette, per evitare nomi doppi. */
  siblingNames: string[];
}

const parseVector = (v: string | null): number[] | null => (v ? (JSON.parse(v) as number[]) : null);

/** Documenti diretti della cartella con il loro embedding medio, e sottocartelle automatiche esistenti. */
export async function loadSplitInputs(tx: Tx, spaceId: string, folderId: string | null, dims: number): Promise<SplitInputs | null> {
  const [s] = await tx.execute<{ name: string }>(sql`select name from space where id = ${spaceId}`).then((r) => r.rows);
  if (!s) return null;
  let folderName: string | null = null;
  if (folderId) {
    const [f] = await tx.select({ name: folder.name }).from(folder).where(and(eq(folder.id, folderId), eq(folder.spaceId, spaceId)));
    if (!f) return null;
    folderName = f.name;
  }
  const docs = await tx.execute<{ id: string; name: string; summary: string | null; status: string; embedding: string | null }>(sql`
    select d.id, d.name, d.summary, d.status::text as status,
      (select avg(c.embedding)::text from chunk c
        where c.document_id = d.id and c.embedding is not null and vector_dims(c.embedding) = ${dims}) as embedding
    from document d
    where d.space_id = ${spaceId} and ${folderId ? sql`d.folder_id = ${folderId}` : sql`d.folder_id is null`}
    order by d.name`);
  const subs = await tx.execute<{ id: string; name: string; origin: string; documents: number; centroid: string | null }>(sql`
    select f.id, f.name, f.origin::text as origin,
      (select count(*)::int from document d where d.folder_id = f.id) as documents,
      (select avg(c.embedding)::text from document d join chunk c on c.document_id = d.id
        where d.folder_id = f.id and c.embedding is not null and vector_dims(c.embedding) = ${dims}) as centroid
    from folder f
    where f.space_id = ${spaceId} and ${folderId ? sql`f.parent_id = ${folderId}` : sql`f.parent_id is null`}
    order by f.name`);
  return {
    folderName,
    spaceName: s.name,
    documents: docs.rows.map((d) => ({ ...d, embedding: parseVector(d.embedding) })),
    autoFolders: subs.rows
      .filter((f) => f.origin === "auto_split")
      .map((f) => ({ id: f.id, name: f.name, documents: f.documents, centroid: parseVector(f.centroid) })),
    siblingNames: subs.rows.map((f) => f.name),
  };
}

export interface SplitGroupInput {
  /** Sottocartella automatica esistente in cui aggiungere i documenti... */
  folderId?: string;
  /** ...oppure nome di una nuova sottocartella. */
  name?: string;
  documentIds: readonly string[];
}

export interface ApplySplitResult {
  folders: Array<{ id: string; name: string; created: boolean; documents: number; concepts: number }>;
  movedDocuments: number;
  movedConcepts: number;
  /** Documenti rimasti nella cartella: in indicizzazione, già spostati o con un nome già presente. */
  skippedDocuments: string[];
}

/** Nome libero tra le sottocartelle: "Contratti", poi "Contratti (2)"... */
function freeName(wanted: string, taken: Set<string>): string {
  const base = wanted.trim().slice(0, 120) || "Altro";
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i})`;
  taken.add(name.toLowerCase());
  return name;
}

/**
 * Applica una divisione: crea le sottocartelle (origin auto_split), sposta i documenti e i concept che
 * dipendono solo da documenti finiti nella stessa sottocartella, scrive audit e log.md.
 *
 * I permessi non cambiano: le nuove cartelle non hanno voci ACL proprie e ereditano da quella divisa, quindi
 * ogni documento resta leggibile e scrivibile esattamente dalle stesse persone. Un documento in indicizzazione
 * resta dov'è (il job che lo elabora ha già calcolato i percorsi dei concept); verrà considerato alla prossima
 * divisione.
 */
export async function applyFolderSplit(
  tx: Tx,
  input: {
    spaceId: string;
    folderId: string | null;
    /** Percorso OKF della cartella divisa (nomi slugificati), per riscrivere i percorsi dei concept. */
    folderPath: string;
    slug: (name: string) => string;
    groups: readonly SplitGroupInput[];
    actor: string;
  },
): Promise<ApplySplitResult> {
  const orgId = await currentOrgId(tx);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`split:${input.spaceId}:${input.folderId ?? "root"}`}))`);

  const allIds = input.groups.flatMap((g) => [...g.documentIds]);
  const locked = allIds.length
    ? await tx
        .select({ id: document.id, name: document.name, status: document.status })
        .from(document)
        .where(and(folderWhere(input.spaceId, input.folderId), inArray(document.id, allIds)))
        .for("update")
    : [];
  const movable = new Map(locked.filter((d) => d.status !== "processing").map((d) => [d.id, d]));

  const siblings = await tx
    .select({ id: folder.id, name: folder.name, origin: folder.origin })
    .from(folder)
    .where(and(eq(folder.spaceId, input.spaceId), input.folderId ? eq(folder.parentId, input.folderId) : isNull(folder.parentId)));
  const taken = new Set(siblings.map((f) => f.name.toLowerCase()));
  const autoIds = new Set(siblings.filter((f) => f.origin === "auto_split").map((f) => f.id));

  const result: ApplySplitResult = { folders: [], movedDocuments: 0, movedConcepts: 0, skippedDocuments: [] };
  const destination = new Map<string, { folderId: string; name: string }>();

  for (const g of input.groups) {
    const ids = g.documentIds.filter((id) => movable.has(id));
    if (!ids.length) continue;
    let target: { id: string; name: string; created: boolean };
    if (g.folderId) {
      const existing = siblings.find((f) => f.id === g.folderId);
      if (!existing || !autoIds.has(existing.id)) throw new Error(`cartella ${g.folderId}: non è una sottocartella automatica di quella divisa`);
      target = { id: existing.id, name: existing.name, created: false };
    } else {
      const name = freeName(g.name ?? "Altro", taken);
      const [f] = await tx
        .insert(folder)
        .values({ orgId, spaceId: input.spaceId, parentId: input.folderId, name, origin: "auto_split" })
        .returning({ id: folder.id });
      target = { id: f!.id, name, created: true };
    }
    // un nome già presente nella sottocartella resta dov'è (non dovrebbe succedere: i nomi si cercano in tutto l'albero automatico)
    const clashes = new Set(
      (
        await tx
          .select({ name: document.name })
          .from(document)
          .where(and(eq(document.folderId, target.id), inArray(document.name, ids.map((id) => movable.get(id)!.name))))
      ).map((r) => r.name),
    );
    const moving = ids.filter((id) => !clashes.has(movable.get(id)!.name));
    if (moving.length) {
      await tx.update(document).set({ folderId: target.id }).where(inArray(document.id, moving));
      for (const id of moving) destination.set(id, { folderId: target.id, name: target.name });
    }
    result.folders.push({ id: target.id, name: target.name, created: target.created, documents: moving.length, concepts: 0 });
    result.movedDocuments += moving.length;
  }
  result.skippedDocuments = allIds.filter((id) => !destination.has(id));

  // concept della cartella: si spostano quelli le cui fonti documento sono finite tutte nella stessa sottocartella
  if (destination.size) {
    const rows = await tx
      .select({ id: concept.id, path: concept.path, documentId: conceptSource.documentId })
      .from(concept)
      .innerJoin(conceptSource, and(eq(conceptSource.conceptId, concept.id), eq(conceptSource.conceptVersion, concept.currentVersion)))
      .where(
        and(
          eq(concept.spaceId, input.spaceId),
          input.folderId ? eq(concept.folderId, input.folderId) : isNull(concept.folderId),
          eq(conceptSource.kind, "document"),
        ),
      );
    const byConcept = new Map<string, { path: string; docs: Set<string> }>();
    for (const r of rows) {
      const c = byConcept.get(r.id) ?? { path: r.path, docs: new Set<string>() };
      c.docs.add(r.documentId!);
      byConcept.set(r.id, c);
    }
    const prefix = input.folderPath ? `${input.folderPath}/` : "";
    for (const [id, c] of byConcept) {
      const targets = new Set([...c.docs].map((d) => destination.get(d)?.folderId));
      if (targets.size !== 1 || targets.has(undefined)) continue;
      if (!c.path.startsWith(prefix)) continue;
      const dest = [...c.docs].map((d) => destination.get(d)!)[0]!;
      const newPath = `${prefix}${input.slug(dest.name)}/${c.path.slice(prefix.length)}`;
      const [clash] = await tx
        .select({ id: concept.id })
        .from(concept)
        .where(and(eq(concept.spaceId, input.spaceId), eq(concept.path, newPath)));
      if (clash) continue;
      await tx.update(concept).set({ folderId: dest.folderId, path: newPath }).where(eq(concept.id, id));
      await appendChangeLog(tx, {
        spaceId: input.spaceId,
        conceptId: id,
        conceptPath: newPath,
        action: "spostato",
        actor: input.actor,
        summary: `da ${c.path}, divisione automatica della cartella`,
      });
      result.movedConcepts++;
      const f = result.folders.find((x) => x.id === dest.folderId);
      if (f) f.concepts++;
    }
  }

  if (destination.size) await refreshEffectiveRead(tx, { documentIds: [...destination.keys()] });
  await audit(tx, {
    actor: input.actor,
    action: "folder.split",
    resourceType: input.folderId ? "folder" : "space",
    resourceId: input.folderId ?? input.spaceId,
    details: {
      folders: result.folders.map((f) => ({ id: f.id, name: f.name, created: f.created, documents: f.documents, concepts: f.concepts })),
      movedDocuments: result.movedDocuments,
      movedConcepts: result.movedConcepts,
      skippedDocuments: result.skippedDocuments.length,
    },
  });
  return result;
}
