import { eq, inArray, sql } from "drizzle-orm";
import { PermissionResolver, type AclEntry, type Decision, type OrgSnapshot, type ResourceRef } from "@sb/permissions";
import type { Permission } from "@sb/shared";
import { currentOrgId, type Tx } from "../client.ts";
import { aclEntry, appUser, document, effectiveRead, folder, groupMember, space } from "../schema.ts";

/** Carica i dati dell'organizzazione corrente (quella impostata da withOrg) necessari ai permessi. */
export async function loadOrgSnapshot(tx: Tx): Promise<OrgSnapshot> {
  // query in sequenza: una transazione usa una sola connessione
  const users = await tx.select({ id: appUser.id, role: appUser.role, active: appUser.active }).from(appUser);
  const members = await tx.select({ groupId: groupMember.groupId, userId: groupMember.userId }).from(groupMember);
  const spaces = await tx.select({ id: space.id, visibility: space.visibility }).from(space);
  const folders = await tx.select({ id: folder.id, spaceId: folder.spaceId, parentId: folder.parentId }).from(folder);
  const documents = await tx
    .select({ id: document.id, spaceId: document.spaceId, folderId: document.folderId })
    .from(document);
  const acl = await tx.select().from(aclEntry);
  return {
    users,
    groupMembers: members,
    spaces,
    folders,
    documents,
    acl: acl.map(
      (e): AclEntry => ({
        principalType: e.principalType,
        principalId: (e.principalType === "user" ? e.userId : e.groupId)!,
        resourceType: e.resourceType,
        resourceId: (e.resourceType === "space" ? e.spaceId : e.resourceType === "folder" ? e.folderId : e.documentId)!,
        permission: e.permission,
        effect: e.effect,
      }),
    ),
  };
}

export async function checkPermission(
  tx: Tx,
  userId: string,
  resource: ResourceRef,
  required: Permission,
): Promise<Decision> {
  return new PermissionResolver(await loadOrgSnapshot(tx)).check(userId, resource, required);
}

/**
 * Ricalcola effective_read per l'organizzazione corrente, oppure solo per alcuni documenti.
 * Va chiamato dopo ogni modifica di ACL, gruppi, utenti, cartelle o documenti.
 */
export async function refreshEffectiveRead(
  tx: Tx,
  options: { documentIds?: readonly string[] } = {},
): Promise<{ rows: number }> {
  // serializza i ricalcoli della stessa organizzazione
  const orgId = await currentOrgId(tx);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"effective_read:" + orgId}))`);
  const resolver = new PermissionResolver(await loadOrgSnapshot(tx));
  const pairs = resolver.effectiveRead(options.documentIds);

  if (options.documentIds) {
    if (options.documentIds.length > 0) {
      await tx.delete(effectiveRead).where(inArray(effectiveRead.documentId, [...options.documentIds]));
    }
  } else {
    await tx.delete(effectiveRead);
  }

  for (let i = 0; i < pairs.length; i += 1000) {
    const batch = pairs.slice(i, i + 1000);
    await tx.insert(effectiveRead).values(batch.map((p) => ({ ...p, orgId })));
  }
  return { rows: pairs.length };
}

/** Documenti leggibili dall'utente, eventualmente in uno space. */
export async function listReadableDocuments(tx: Tx, userId: string, options: { spaceId?: string } = {}) {
  const q = tx
    .select({
      id: document.id,
      spaceId: document.spaceId,
      folderId: document.folderId,
      name: document.name,
      status: document.status,
    })
    .from(document)
    .innerJoin(effectiveRead, eq(effectiveRead.documentId, document.id))
    .where(
      options.spaceId
        ? sql`${effectiveRead.userId} = ${userId} and ${document.spaceId} = ${options.spaceId}`
        : eq(effectiveRead.userId, userId),
    )
    .orderBy(document.name);
  return q;
}
