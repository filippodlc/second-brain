import {
  permissionRank,
  type AclEffect,
  type OrgRole,
  type Permission,
  type PrincipalType,
  type ResourceType,
  type SpaceVisibility,
} from "@sb/shared";

/**
 * Valutazione dei permessi, senza dipendenze dal database.
 *
 * Regole (dal documento di architettura):
 * - il permesso si eredita da space a cartella (anche annidata) a documento;
 * - una voce più specifica prevale su una più generale;
 * - a parità di livello la negazione vince;
 * - un allow di livello L concede L e i livelli inferiori, un deny di livello L nega L e i superiori;
 * - uno space con visibilità "organization" concede read a tutti i membri, se nessuna voce decide prima;
 * - owner e admin dell'organizzazione hanno accesso completo.
 */

export interface UserCtx {
  id: string;
  role: OrgRole;
  groupIds: readonly string[];
}

export interface AclEntry {
  principalType: PrincipalType;
  principalId: string;
  resourceType: ResourceType;
  resourceId: string;
  permission: Permission;
  effect: AclEffect;
}

export interface ResourceRef {
  type: ResourceType;
  id: string;
}

export type Decision =
  | { allowed: true; reason: "org_role" | "acl" | "space_visibility"; at?: ResourceRef }
  | { allowed: false; reason: "acl_deny" | "no_grant"; at?: ResourceRef };

const key = (type: ResourceType, id: string) => `${type}:${id}`;

export class AclIndex {
  private byResource = new Map<string, AclEntry[]>();
  constructor(entries: Iterable<AclEntry>) {
    for (const e of entries) {
      const k = key(e.resourceType, e.resourceId);
      const list = this.byResource.get(k);
      if (list) list.push(e);
      else this.byResource.set(k, [e]);
    }
  }
  forResource(r: ResourceRef): readonly AclEntry[] {
    return this.byResource.get(key(r.type, r.id)) ?? [];
  }
}

function matchesUser(e: AclEntry, user: UserCtx): boolean {
  return e.principalType === "user" ? e.principalId === user.id : user.groupIds.includes(e.principalId);
}

/**
 * Decide se `user` ha il permesso `required` su una risorsa.
 * `chain` va dalla risorsa più specifica allo space (es. documento, cartella, cartella padre, space).
 */
export function evaluate(
  user: UserCtx,
  chain: readonly ResourceRef[],
  spaceVisibility: SpaceVisibility,
  acl: AclIndex,
  required: Permission,
): Decision {
  if (user.role === "owner" || user.role === "admin") return { allowed: true, reason: "org_role" };
  const need = permissionRank(required);
  for (const node of chain) {
    const entries = acl.forResource(node).filter((e) => matchesUser(e, user));
    if (entries.some((e) => e.effect === "deny" && permissionRank(e.permission) <= need)) {
      return { allowed: false, reason: "acl_deny", at: node };
    }
    if (entries.some((e) => e.effect === "allow" && permissionRank(e.permission) >= need)) {
      return { allowed: true, reason: "acl", at: node };
    }
  }
  if (required === "read" && spaceVisibility === "organization") {
    return { allowed: true, reason: "space_visibility" };
  }
  return { allowed: false, reason: "no_grant" };
}

/** Fotografia dei dati di un'organizzazione necessari per calcolare i permessi effettivi. */
export interface OrgSnapshot {
  users: readonly { id: string; role: OrgRole; active: boolean }[];
  groupMembers: readonly { groupId: string; userId: string }[];
  spaces: readonly { id: string; visibility: SpaceVisibility }[];
  folders: readonly { id: string; spaceId: string; parentId: string | null }[];
  documents: readonly { id: string; spaceId: string; folderId: string | null }[];
  acl: readonly AclEntry[];
}

export class PermissionResolver {
  private acl: AclIndex;
  private users = new Map<string, UserCtx & { active: boolean }>();
  private spaces = new Map<string, SpaceVisibility>();
  private folders = new Map<string, { spaceId: string; parentId: string | null }>();
  private documents = new Map<string, { spaceId: string; folderId: string | null }>();

  constructor(s: OrgSnapshot) {
    this.acl = new AclIndex(s.acl);
    const groupsByUser = new Map<string, string[]>();
    for (const m of s.groupMembers) {
      const g = groupsByUser.get(m.userId);
      if (g) g.push(m.groupId);
      else groupsByUser.set(m.userId, [m.groupId]);
    }
    for (const u of s.users) this.users.set(u.id, { ...u, groupIds: groupsByUser.get(u.id) ?? [] });
    for (const sp of s.spaces) this.spaces.set(sp.id, sp.visibility);
    for (const f of s.folders) this.folders.set(f.id, f);
    for (const d of s.documents) this.documents.set(d.id, d);
  }

  /** Catena di risorse dalla più specifica allo space. */
  chain(resource: ResourceRef): { chain: ResourceRef[]; spaceId: string } {
    const chain: ResourceRef[] = [resource];
    let spaceId: string;
    let folderId: string | null;
    if (resource.type === "space") {
      return { chain, spaceId: resource.id };
    } else if (resource.type === "document") {
      const d = this.documents.get(resource.id);
      if (!d) throw new Error(`documento sconosciuto: ${resource.id}`);
      spaceId = d.spaceId;
      folderId = d.folderId;
    } else {
      const f = this.folders.get(resource.id);
      if (!f) throw new Error(`cartella sconosciuta: ${resource.id}`);
      spaceId = f.spaceId;
      folderId = f.parentId;
    }
    const seen = new Set<string>();
    while (folderId) {
      if (seen.has(folderId)) throw new Error(`ciclo nell'albero delle cartelle: ${folderId}`);
      seen.add(folderId);
      chain.push({ type: "folder", id: folderId });
      folderId = this.folders.get(folderId)?.parentId ?? null;
    }
    chain.push({ type: "space", id: spaceId });
    return { chain, spaceId };
  }

  check(userId: string, resource: ResourceRef, required: Permission): Decision {
    const user = this.users.get(userId);
    if (!user || !user.active) return { allowed: false, reason: "no_grant" };
    const { chain, spaceId } = this.chain(resource);
    const visibility = this.spaces.get(spaceId);
    if (!visibility) throw new Error(`space sconosciuto: ${spaceId}`);
    return evaluate(user, chain, visibility, this.acl, required);
  }

  /** Tutte le coppie (utente, documento) con permesso di lettura: il contenuto di effective_read. */
  effectiveRead(documentIds?: Iterable<string>): { userId: string; documentId: string }[] {
    const docs = documentIds ? [...documentIds] : [...this.documents.keys()];
    const out: { userId: string; documentId: string }[] = [];
    for (const documentId of docs) {
      if (!this.documents.has(documentId)) continue;
      for (const userId of this.users.keys()) {
        if (this.check(userId, { type: "document", id: documentId }, "read").allowed) {
          out.push({ userId, documentId });
        }
      }
    }
    return out;
  }
}
