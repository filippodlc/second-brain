import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { PermissionResolver, type ResourceRef } from "@sb/permissions";
import { currentOrgId, type Tx } from "../client.ts";
import { appUser, changeLog, concept, notification, space, spaceFollow } from "../schema.ts";
import { loadOrgSnapshot } from "./permissions.ts";

// ---------------------------------------------------------------------------
// Chi vede un concept, chi lo può modificare
// ---------------------------------------------------------------------------

/**
 * Utenti attivi che vedono la versione corrente di un concept: leggono tutte le sue fonti documento
 * (e ce n'è almeno una). È la stessa regola di listVisibleConcepts, vista dal lato dei destinatari.
 */
export async function conceptReaders(tx: Tx, conceptId: string): Promise<string[]> {
  const res = await tx.execute<{ user_id: string }>(sql`
    with srcs as (
      select distinct cs.document_id
      from concept k
      join concept_source cs on cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document'
      where k.id = ${conceptId})
    select er.user_id
    from effective_read er
    join app_user u on u.id = er.user_id and u.active
    where er.document_id in (select document_id from srcs)
    group by er.user_id
    having count(distinct er.document_id) = (select count(*) from srcs) and (select count(*) from srcs) > 0`);
  return res.rows.map((r) => r.user_id);
}

/** Risorsa su cui serve write per modificare un concept: la sua cartella, o lo space. */
export const conceptWriteResource = (c: { spaceId: string; folderId: string | null }): ResourceRef =>
  c.folderId ? { type: "folder", id: c.folderId } : { type: "space", id: c.spaceId };

/** Utenti che vedono il concept e lo possono modificare: i responsabili a cui vanno revisioni e scadenze. */
export async function conceptEditors(tx: Tx, conceptId: string): Promise<string[]> {
  const [c] = await tx.select({ spaceId: concept.spaceId, folderId: concept.folderId }).from(concept).where(eq(concept.id, conceptId));
  if (!c) return [];
  const readers = await conceptReaders(tx, conceptId);
  if (!readers.length) return [];
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  return readers.filter((u) => resolver.check(u, conceptWriteResource(c), "write").allowed);
}

/** Il concept è visibile all'utente (legge tutte le fonti documento della versione corrente)? */
export async function canSeeConcept(tx: Tx, userId: string, conceptId: string): Promise<boolean> {
  const res = await tx.execute(sql`
    select 1 from concept k
    where k.id = ${conceptId}
      and exists (select 1 from concept_source cs where cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document')
      and not exists (
        select 1 from concept_source cs
        where cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document'
          and not exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = cs.document_id))`);
  return res.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Notifiche
// ---------------------------------------------------------------------------

export interface NotificationInput {
  kind: string;
  title: string;
  body?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  spaceId?: string | null;
}

/**
 * Crea la stessa notifica per più utenti (senza doppioni). Chi chiama deve aver già filtrato i destinatari
 * su chi può vedere la risorsa: il titolo può contenere il nome di un concept.
 */
export async function notify(tx: Tx, recipients: Iterable<string>, n: NotificationInput): Promise<number> {
  const users = [...new Set(recipients)];
  if (!users.length) return 0;
  const orgId = await currentOrgId(tx);
  await tx.insert(notification).values(
    users.map((userId) => ({
      orgId,
      userId,
      kind: n.kind,
      title: n.title,
      body: n.body ?? null,
      resourceType: n.resourceType ?? null,
      resourceId: n.resourceId ?? null,
      spaceId: n.spaceId ?? null,
    })),
  );
  return users.length;
}

/**
 * Notifica una modifica di un concept a chi segue il suo space e lo può vedere, escluso chi l'ha fatta.
 */
export async function notifyConceptFollowers(
  tx: Tx,
  input: { conceptId: string; exclude?: readonly string[] } & Omit<NotificationInput, "resourceType" | "resourceId" | "spaceId">,
): Promise<number> {
  const [c] = await tx.select({ spaceId: concept.spaceId }).from(concept).where(eq(concept.id, input.conceptId));
  if (!c) return 0;
  const followers = await tx.select({ userId: spaceFollow.userId }).from(spaceFollow).where(eq(spaceFollow.spaceId, c.spaceId));
  if (!followers.length) return 0;
  const readers = new Set(await conceptReaders(tx, input.conceptId));
  const exclude = new Set(input.exclude ?? []);
  const to = followers.map((f) => f.userId).filter((u) => readers.has(u) && !exclude.has(u));
  return notify(tx, to, { kind: input.kind, title: input.title, body: input.body, resourceType: "concept", resourceId: input.conceptId, spaceId: c.spaceId });
}

export async function listNotifications(
  tx: Tx,
  userId: string,
  options: { unreadOnly?: boolean; limit?: number; before?: Date } = {},
) {
  return tx
    .select()
    .from(notification)
    .where(
      and(
        eq(notification.userId, userId),
        options.unreadOnly ? isNull(notification.readAt) : undefined,
        options.before ? lt(notification.createdAt, options.before) : undefined,
      ),
    )
    .orderBy(desc(notification.createdAt), desc(notification.id))
    .limit(Math.min(options.limit ?? 50, 200));
}

export async function countUnreadNotifications(tx: Tx, userId: string): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(notification)
    .where(and(eq(notification.userId, userId), isNull(notification.readAt)));
  return r?.n ?? 0;
}

/** Segna come lette alcune notifiche dell'utente, o tutte. */
export async function markNotificationsRead(tx: Tx, userId: string, ids?: readonly string[]): Promise<number> {
  const rows = await tx
    .update(notification)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(notification.userId, userId),
        isNull(notification.readAt),
        ids ? (ids.length ? inArray(notification.id, [...ids]) : sql`false`) : undefined,
      ),
    )
    .returning({ id: notification.id });
  return rows.length;
}

// ---------------------------------------------------------------------------
// Space seguiti
// ---------------------------------------------------------------------------

/** Space che l'utente può leggere, con i permessi effettivi e se li segue. */
export async function listSpacesForUser(tx: Tx, userId: string) {
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  const spaces = await tx.select({ id: space.id, name: space.name, slug: space.slug, visibility: space.visibility }).from(space).orderBy(space.name);
  const follows = new Set(
    (await tx.select({ spaceId: spaceFollow.spaceId }).from(spaceFollow).where(eq(spaceFollow.userId, userId))).map((f) => f.spaceId),
  );
  return spaces
    .filter((s) => resolver.check(userId, { type: "space", id: s.id }, "read").allowed)
    .map((s) => ({
      ...s,
      canWrite: resolver.check(userId, { type: "space", id: s.id }, "write").allowed,
      following: follows.has(s.id),
    }));
}

/** Segue uno space; serve il permesso read. Restituisce false se lo space non è leggibile. */
export async function followSpace(tx: Tx, userId: string, spaceId: string): Promise<boolean> {
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  if (!resolver.check(userId, { type: "space", id: spaceId }, "read").allowed) return false;
  const orgId = await currentOrgId(tx);
  await tx.insert(spaceFollow).values({ orgId, userId, spaceId }).onConflictDoNothing();
  return true;
}

export async function unfollowSpace(tx: Tx, userId: string, spaceId: string): Promise<void> {
  await tx.delete(spaceFollow).where(and(eq(spaceFollow.userId, userId), eq(spaceFollow.spaceId, spaceId)));
}

// ---------------------------------------------------------------------------
// log.md
// ---------------------------------------------------------------------------

export interface ChangeLogInput {
  spaceId: string;
  conceptId?: string | null;
  conceptPath?: string | null;
  action: string;
  actor: string;
  summary: string;
}

export async function appendChangeLog(tx: Tx, entry: ChangeLogInput): Promise<void> {
  await tx.insert(changeLog).values({ orgId: await currentOrgId(tx), ...entry, conceptId: entry.conceptId ?? null, conceptPath: entry.conceptPath ?? null });
}

/**
 * Righe del log.md di uno space visibili all'utente: quelle di space e quelle dei concept che vede.
 * Le righe di un concept non più esistente restano nascoste, perché il percorso potrebbe essere riservato.
 */
export async function listChangeLog(tx: Tx, userId: string, spaceId: string, options: { limit?: number } = {}) {
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  if (!resolver.check(userId, { type: "space", id: spaceId }, "read").allowed) return null;
  const rows = await tx.execute<{
    id: number;
    concept_id: string | null;
    concept_path: string | null;
    action: string;
    actor: string;
    summary: string;
    created_at: Date;
  }>(sql`
    select l.id, l.concept_id, l.concept_path, l.action, l.actor, l.summary, l.created_at
    from change_log l
    where l.space_id = ${spaceId}
      and (
        (l.concept_id is null and l.concept_path is null)
        or (l.concept_id is not null
          and exists (select 1 from concept k join concept_source cs on cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document' where k.id = l.concept_id)
          and not exists (
            select 1 from concept k join concept_source cs on cs.concept_id = k.id and cs.concept_version = k.current_version and cs.kind = 'document'
            where k.id = l.concept_id
              and not exists (select 1 from effective_read er where er.user_id = ${userId} and er.document_id = cs.document_id))))
    order by l.created_at desc, l.id desc
    limit ${Math.min(options.limit ?? 200, 1000)}`);
  return rows.rows.map((r) => ({
    id: Number(r.id),
    conceptId: r.concept_id,
    conceptPath: r.concept_path,
    action: r.action,
    actor: r.actor,
    summary: r.summary,
    createdAt: new Date(r.created_at),
  }));
}

/** log.md di OKF: più recenti in cima, raggruppati per data. */
export function renderLogFile(entries: ReadonlyArray<{ conceptPath: string | null; action: string; actor: string; summary: string; createdAt: Date }>): string {
  const byDay = new Map<string, string[]>();
  for (const e of [...entries].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
    const day = e.createdAt.toISOString().slice(0, 10);
    const target = e.conceptPath ? ` [${e.conceptPath}](${e.conceptPath})` : "";
    const line = `- ${e.action}${target}: ${e.summary.replace(/\s+/g, " ").trim()} (${e.actor})`;
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(line);
  }
  const parts = ["# Log", ""];
  for (const [day, lines] of byDay) parts.push(`## ${day}`, "", ...lines, "");
  return parts.join("\n").trimEnd() + "\n";
}

/** Nome visualizzato degli utenti, per firme di note e notifiche. */
export async function userNames(tx: Tx, ids: readonly string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await tx.select({ id: appUser.id, name: appUser.displayName }).from(appUser).where(inArray(appUser.id, [...ids]));
  return new Map(rows.map((r) => [r.id, r.name]));
}
