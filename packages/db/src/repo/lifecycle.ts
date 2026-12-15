import { and, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import { PermissionResolver } from "@sb/permissions";
import type { OkfFrontmatter } from "@sb/shared";
import type { Db, Tx } from "../client.ts";
import { concept, conceptVersion } from "../schema.ts";
import { audit } from "./audit.ts";
import { updateConcept } from "./concepts.ts";
import { currentConceptSources } from "./corrections.ts";
import {
  appendChangeLog,
  canSeeConcept,
  conceptEditors,
  conceptWriteResource,
  notify,
  notifyConceptFollowers,
} from "./notifications.ts";
import { loadOrgSnapshot } from "./permissions.ts";

// ---------------------------------------------------------------------------
// Revisione periodica dei concept scaduti (stale_after)
// ---------------------------------------------------------------------------

/**
 * Data di scadenza di una versione: stale_after del frontmatter (data o data e ora ISO), oppure, se
 * configurata, la data di generazione più `defaultDays`. null se non scade.
 */
export function staleDeadline(frontmatter: OkfFrontmatter, generatedAt: Date, defaultDays?: number): Date | null {
  if (frontmatter.stale_after) {
    const t = Date.parse(frontmatter.stale_after);
    return Number.isNaN(t) ? null : new Date(t);
  }
  if (defaultDays && defaultDays > 0) return new Date(generatedAt.getTime() + defaultDays * 86_400_000);
  return null;
}

export interface StaleScanResult {
  /** Concept diventati scaduti in questa scansione. */
  marked: Array<{ id: string; path: string; notified: number }>;
  /** Concept che erano scaduti e hanno ora una scadenza futura (es. stale_after cambiato). */
  cleared: number;
}

/**
 * Scansione dell'organizzazione corrente: segna con stale_since i concept la cui scadenza è passata, avvisa
 * i responsabili (chi vede il concept e lo può modificare) e scrive log.md. I concept deprecated non scadono.
 * Idempotente: un concept già segnato non genera nuove notifiche.
 */
export async function scanStaleConcepts(tx: Tx, options: { now?: Date; defaultDays?: number } = {}): Promise<StaleScanResult> {
  const now = options.now ?? new Date();
  const rows = await tx
    .select({
      id: concept.id,
      spaceId: concept.spaceId,
      path: concept.path,
      title: concept.title,
      staleSince: concept.staleSince,
      frontmatter: conceptVersion.frontmatter,
      generatedAt: conceptVersion.generatedAt,
    })
    .from(concept)
    .innerJoin(conceptVersion, and(eq(conceptVersion.conceptId, concept.id), eq(conceptVersion.version, concept.currentVersion)))
    .where(ne(concept.status, "deprecated"));
  const marked: StaleScanResult["marked"] = [];
  let cleared = 0;
  for (const r of rows) {
    const deadline = staleDeadline(r.frontmatter, r.generatedAt, options.defaultDays);
    const expired = deadline !== null && deadline <= now;
    if (expired && !r.staleSince) {
      await tx.update(concept).set({ staleSince: now }).where(eq(concept.id, r.id));
      const editors = await conceptEditors(tx, r.id);
      const notified = await notify(tx, editors, {
        kind: "concept.stale",
        title: `Da riconfermare: ${r.title ?? r.path}`,
        body: `Scaduto il ${deadline!.toISOString().slice(0, 10)}: conferma che è ancora valido, correggilo o deprecalo.`,
        resourceType: "concept",
        resourceId: r.id,
        spaceId: r.spaceId,
      });
      await appendChangeLog(tx, {
        spaceId: r.spaceId,
        conceptId: r.id,
        conceptPath: r.path,
        action: "scaduto",
        actor: "process:stale-review",
        summary: `stale_after superato (${deadline!.toISOString().slice(0, 10)})`,
      });
      marked.push({ id: r.id, path: r.path, notified });
    } else if (!expired && r.staleSince) {
      await tx.update(concept).set({ staleSince: null }).where(eq(concept.id, r.id));
      cleared++;
    }
  }
  return { marked, cleared };
}

/** Concept scaduti che l'utente vede e può modificare: la sua coda di revisione periodica. */
export async function listStaleConcepts(tx: Tx, userId: string) {
  const rows = await tx
    .select({
      id: concept.id,
      spaceId: concept.spaceId,
      folderId: concept.folderId,
      path: concept.path,
      title: concept.title,
      status: concept.status,
      staleSince: concept.staleSince,
      currentVersion: concept.currentVersion,
      frontmatter: conceptVersion.frontmatter,
    })
    .from(concept)
    .innerJoin(conceptVersion, and(eq(conceptVersion.conceptId, concept.id), eq(conceptVersion.version, concept.currentVersion)))
    .where(isNotNull(concept.staleSince))
    .orderBy(concept.staleSince);
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  const out = [];
  for (const r of rows) {
    if (!resolver.check(userId, conceptWriteResource(r), "write").allowed) continue;
    if (!(await canSeeConcept(tx, userId, r.id))) continue;
    out.push({
      id: r.id,
      spaceId: r.spaceId,
      path: r.path,
      title: r.title,
      status: r.status,
      staleSince: r.staleSince,
      staleAfter: r.frontmatter.stale_after ?? null,
      currentVersion: r.currentVersion,
    });
  }
  return out;
}

export type LifecycleResult =
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "conflict"; currentVersion: number }
  | { status: "done"; version: number };

async function editable(tx: Tx, userId: string, conceptId: string) {
  const [k] = await tx.select().from(concept).where(eq(concept.id, conceptId)).for("update");
  if (!k || !(await canSeeConcept(tx, userId, conceptId))) return { status: "not_found" as const };
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  if (!resolver.check(userId, conceptWriteResource(k), "write").allowed) return { status: "forbidden" as const };
  return { status: "ok" as const, concept: k };
}

/**
 * Riconferma di un concept scaduto: il contenuto non cambia, quindi non nasce una nuova versione (e la verifica
 * resta valida); si aggiorna stale_after della versione corrente, come fa il fact checking con verified e status.
 */
export async function confirmConceptFresh(
  tx: Tx,
  input: { userId: string; conceptId: string; expectedVersion: number; staleAfter: Date; note?: string },
): Promise<LifecycleResult> {
  const e = await editable(tx, input.userId, input.conceptId);
  if (e.status !== "ok") return e;
  const k = e.concept;
  if (k.currentVersion !== input.expectedVersion) return { status: "conflict", currentVersion: k.currentVersion };
  const [v] = await tx
    .select({ id: conceptVersion.id, frontmatter: conceptVersion.frontmatter })
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, k.id), eq(conceptVersion.version, k.currentVersion)));
  const staleAfter = input.staleAfter.toISOString().slice(0, 10);
  await tx.update(conceptVersion).set({ frontmatter: { ...v!.frontmatter, stale_after: staleAfter } }).where(eq(conceptVersion.id, v!.id));
  await tx.update(concept).set({ staleSince: null }).where(eq(concept.id, k.id));
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: "concept.freshness_confirmed",
    resourceType: "concept",
    resourceId: k.id,
    details: { version: k.currentVersion, staleAfter, note: input.note },
  });
  await appendChangeLog(tx, {
    spaceId: k.spaceId,
    conceptId: k.id,
    conceptPath: k.path,
    action: "riconfermato",
    actor: `human:${input.userId}`,
    summary: `ancora valido, prossima revisione entro il ${staleAfter}`,
  });
  return { status: "done", version: k.currentVersion };
}

/** Deprecazione di un concept (status deprecated, eventuale superseded_by), con notifica a chi segue lo space. */
export async function deprecateConcept(
  tx: Tx,
  input: { userId: string; conceptId: string; expectedVersion: number; supersededBy?: string; note?: string },
): Promise<LifecycleResult> {
  const e = await editable(tx, input.userId, input.conceptId);
  if (e.status !== "ok") return e;
  const k = e.concept;
  if (k.currentVersion !== input.expectedVersion) return { status: "conflict", currentVersion: k.currentVersion };
  const [v] = await tx
    .select({ id: conceptVersion.id, frontmatter: conceptVersion.frontmatter })
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, k.id), eq(conceptVersion.version, k.currentVersion)));
  const fm: OkfFrontmatter = { ...v!.frontmatter, status: "deprecated", ...(input.supersededBy ? { superseded_by: input.supersededBy } : {}) };
  await tx.update(conceptVersion).set({ frontmatter: fm }).where(eq(conceptVersion.id, v!.id));
  await tx.update(concept).set({ status: "deprecated", staleSince: null }).where(eq(concept.id, k.id));
  await audit(tx, {
    actor: `human:${input.userId}`,
    action: "concept.deprecated",
    resourceType: "concept",
    resourceId: k.id,
    details: { version: k.currentVersion, supersededBy: input.supersededBy, note: input.note },
  });
  await appendChangeLog(tx, {
    spaceId: k.spaceId,
    conceptId: k.id,
    conceptPath: k.path,
    action: "deprecato",
    actor: `human:${input.userId}`,
    summary: input.supersededBy ? `sostituito da ${input.supersededBy}` : (input.note ?? "non più valido"),
  });
  await notifyConceptFollowers(tx, {
    conceptId: k.id,
    kind: "concept.deprecated",
    title: `Deprecato: ${k.title ?? k.path}`,
    body: input.note ?? null,
    exclude: [input.userId],
  });
  return { status: "done", version: k.currentVersion };
}

// ---------------------------------------------------------------------------
// Modifica manuale e versioni
// ---------------------------------------------------------------------------

/**
 * Modifica manuale di un concept dall'editor: nuova versione con controllo ottimistico (expectedVersion),
 * marcata come corretta a mano. Le fonti restano quelle della versione corrente; il corpo può citare solo
 * fonti esistenti. Un conflitto (qualcuno ha pubblicato nel frattempo) restituisce la versione corrente.
 */
export async function editConceptManually(
  tx: Tx,
  input: {
    userId: string;
    conceptId: string;
    expectedVersion: number;
    body: string;
    title?: string;
    description?: string;
    changeNote?: string;
    embedding?: { embedding: number[]; embeddingModel: string } | null;
  },
): Promise<LifecycleResult | { status: "invalid"; message: string }> {
  const e = await editable(tx, input.userId, input.conceptId);
  if (e.status !== "ok") return e;
  const k = e.concept;
  if (k.currentVersion !== input.expectedVersion) return { status: "conflict", currentVersion: k.currentVersion };
  const [v] = await tx
    .select({ frontmatter: conceptVersion.frontmatter })
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, k.id), eq(conceptVersion.version, k.currentVersion)));
  const sources = await currentConceptSources(tx, k.id, k.currentVersion);
  const keys = new Set(sources.map((s) => s.sourceKey));
  const unknown = [...input.body.matchAll(/\[\^([^\]]+)\]/g)].map((m) => m[1]!).filter((ref) => !keys.has(ref));
  if (unknown.length) return { status: "invalid", message: `note senza fonte: ${[...new Set(unknown)].join(", ")}` };
  const actor = `human:${input.userId}`;
  const fm: OkfFrontmatter = {
    ...v!.frontmatter,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    generated: { by: actor, at: new Date().toISOString() },
  };
  delete fm.verified;
  const row = await updateConcept(tx, k.id, k.currentVersion, {
    frontmatter: fm,
    body: input.body,
    generatedBy: actor,
    changeNote: input.changeNote ?? "Modifica manuale",
    sources,
    ...(input.embedding ? input.embedding : {}),
  });
  await audit(tx, { actor, action: "concept.edited", resourceType: "concept", resourceId: k.id, details: { version: row.currentVersion } });
  await appendChangeLog(tx, {
    spaceId: k.spaceId,
    conceptId: k.id,
    conceptPath: k.path,
    action: "modificato",
    actor,
    summary: `versione ${row.currentVersion}${input.changeNote ? `: ${input.changeNote}` : ", modifica manuale"}`,
  });
  await notifyConceptFollowers(tx, {
    conceptId: k.id,
    kind: "concept.edited",
    title: `Modificato: ${fm.title ?? k.path}`,
    body: input.changeNote ?? null,
    exclude: [input.userId],
  });
  return { status: "done", version: row.currentVersion };
}

/** Storico delle versioni di un concept visibile. */
export async function listConceptVersions(tx: Tx, userId: string, conceptId: string) {
  if (!(await canSeeConcept(tx, userId, conceptId))) return null;
  return tx
    .select({
      version: conceptVersion.version,
      generatedBy: conceptVersion.generatedBy,
      generatedAt: conceptVersion.generatedAt,
      changeNote: conceptVersion.changeNote,
      title: conceptVersion.frontmatter,
    })
    .from(conceptVersion)
    .where(eq(conceptVersion.conceptId, conceptId))
    .orderBy(desc(conceptVersion.version))
    .then((rows) => rows.map(({ title, ...r }) => ({ ...r, title: (title as OkfFrontmatter).title ?? null })));
}

/**
 * Una versione precedente, se l'utente vede il concept oggi. Le fonti di una versione vecchia potrebbero essere
 * diverse: la versione si mostra solo se l'utente legge anche tutti i documenti che citava.
 */
export async function getConceptVersionForUser(tx: Tx, userId: string, conceptId: string, version: number) {
  if (!(await canSeeConcept(tx, userId, conceptId))) return null;
  const res = await tx.execute(
    // fonti documento della versione richiesta non leggibili dall'utente
    sql`
      select 1 from concept_source cs
      where cs.concept_id = ${conceptId} and cs.concept_version = ${version} and cs.kind = 'document'
        and not exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = cs.document_id)
      limit 1`,
  );
  if (res.rows.length) return null;
  const [v] = await tx
    .select()
    .from(conceptVersion)
    .where(and(eq(conceptVersion.conceptId, conceptId), eq(conceptVersion.version, version)));
  if (!v) return null;
  return { version: v.version, frontmatter: v.frontmatter, body: v.body, generatedBy: v.generatedBy, generatedAt: v.generatedAt, changeNote: v.changeNote };
}


/** Id di tutte le organizzazioni (tabella org_directory, fuori dalla row-level security: contiene solo id). */
export async function listOrgIds(db: Db): Promise<string[]> {
  const res = await db.execute<{ org_id: string }>(sql`select org_id from org_directory order by org_id`);
  return res.rows.map((r) => r.org_id);
}
