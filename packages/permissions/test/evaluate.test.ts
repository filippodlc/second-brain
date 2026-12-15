import { describe, expect, it } from "vitest";
import { PermissionResolver, type AclEntry, type OrgSnapshot } from "../src/index.ts";

/*
 * Struttura di prova:
 *   space S (privato)
 *     cartella F1
 *       cartella F2
 *         documento D2
 *       documento D1
 *     documento D0 (radice dello space)
 *   space P (visibilità organizzazione)
 *     documento DP
 */
function snapshot(acl: AclEntry[], extra: Partial<OrgSnapshot> = {}): OrgSnapshot {
  return {
    users: [
      { id: "alice", role: "member", active: true },
      { id: "bob", role: "member", active: true },
      { id: "carla", role: "admin", active: true },
      { id: "ex", role: "member", active: false },
    ],
    groupMembers: [
      { groupId: "hr", userId: "alice" },
      { groupId: "hr", userId: "ex" },
    ],
    spaces: [
      { id: "S", visibility: "private" },
      { id: "P", visibility: "organization" },
    ],
    folders: [
      { id: "F1", spaceId: "S", parentId: null },
      { id: "F2", spaceId: "S", parentId: "F1" },
    ],
    documents: [
      { id: "D0", spaceId: "S", folderId: null },
      { id: "D1", spaceId: "S", folderId: "F1" },
      { id: "D2", spaceId: "S", folderId: "F2" },
      { id: "DP", spaceId: "P", folderId: null },
    ],
    acl,
    ...extra,
  };
}

const allow = (
  principalType: AclEntry["principalType"],
  principalId: string,
  resourceType: AclEntry["resourceType"],
  resourceId: string,
  permission: AclEntry["permission"] = "read",
): AclEntry => ({ principalType, principalId, resourceType, resourceId, permission, effect: "allow" });
const deny = (...args: Parameters<typeof allow>): AclEntry => ({ ...allow(...args), effect: "deny" });

const doc = (id: string) => ({ type: "document" as const, id });

describe("PermissionResolver", () => {
  it("in uno space privato senza ACL un membro non legge nulla", () => {
    const r = new PermissionResolver(snapshot([]));
    expect(r.check("alice", doc("D1"), "read")).toEqual({ allowed: false, reason: "no_grant" });
  });

  it("uno space con visibilità organizzazione concede read ma non write", () => {
    const r = new PermissionResolver(snapshot([]));
    expect(r.check("bob", doc("DP"), "read").allowed).toBe(true);
    expect(r.check("bob", doc("DP"), "write").allowed).toBe(false);
  });

  it("il permesso si eredita da space a cartelle annidate a documento", () => {
    const r = new PermissionResolver(snapshot([allow("group", "hr", "space", "S")]));
    for (const d of ["D0", "D1", "D2"]) expect(r.check("alice", doc(d), "read").allowed).toBe(true);
    expect(r.check("bob", doc("D2"), "read").allowed).toBe(false);
  });

  it("una voce più specifica prevale su una più generale", () => {
    const r = new PermissionResolver(
      snapshot([allow("group", "hr", "space", "S"), deny("user", "alice", "folder", "F2")]),
    );
    expect(r.check("alice", doc("D1"), "read").allowed).toBe(true);
    expect(r.check("alice", doc("D2"), "read")).toMatchObject({ allowed: false, reason: "acl_deny" });
  });

  it("un allow sul documento supera un deny sullo space", () => {
    const r = new PermissionResolver(
      snapshot([deny("group", "hr", "space", "S"), allow("user", "alice", "document", "D2")]),
    );
    expect(r.check("alice", doc("D2"), "read").allowed).toBe(true);
    expect(r.check("alice", doc("D1"), "read").allowed).toBe(false);
  });

  it("a parità di livello la negazione vince", () => {
    const r = new PermissionResolver(
      snapshot([allow("user", "alice", "folder", "F1"), deny("group", "hr", "folder", "F1")]),
    );
    expect(r.check("alice", doc("D1"), "read").allowed).toBe(false);
  });

  it("una negazione nasconde anche un documento di uno space aperto a tutta l'organizzazione", () => {
    const r = new PermissionResolver(snapshot([deny("user", "bob", "document", "DP")]));
    expect(r.check("bob", doc("DP"), "read").allowed).toBe(false);
    expect(r.check("alice", doc("DP"), "read").allowed).toBe(true);
  });

  it("i livelli si includono: admin concede write, un deny su write non toglie read", () => {
    const r = new PermissionResolver(
      snapshot([allow("user", "alice", "space", "S", "admin"), deny("user", "alice", "document", "D1", "write")]),
    );
    expect(r.check("alice", doc("D0"), "write").allowed).toBe(true);
    expect(r.check("alice", doc("D1"), "write").allowed).toBe(false);
    expect(r.check("alice", doc("D1"), "read").allowed).toBe(true);
  });

  it("un deny su read nega anche write e admin", () => {
    const r = new PermissionResolver(
      snapshot([allow("user", "alice", "space", "S", "admin"), deny("user", "alice", "folder", "F1", "read")]),
    );
    expect(r.check("alice", doc("D1"), "admin").allowed).toBe(false);
  });

  it("owner e admin dell'organizzazione hanno accesso completo", () => {
    const r = new PermissionResolver(snapshot([deny("user", "carla", "space", "S")]));
    expect(r.check("carla", doc("D2"), "admin")).toEqual({ allowed: true, reason: "org_role" });
  });

  it("un utente disattivato non vede nulla", () => {
    const r = new PermissionResolver(snapshot([allow("group", "hr", "space", "S")]));
    expect(r.check("ex", doc("D1"), "read").allowed).toBe(false);
    expect(r.check("ex", doc("DP"), "read").allowed).toBe(false);
  });

  it("effectiveRead elenca solo le coppie leggibili", () => {
    const r = new PermissionResolver(
      snapshot([allow("group", "hr", "folder", "F1"), deny("user", "alice", "document", "D2")]),
    );
    const pairs = r.effectiveRead().map((p) => `${p.userId}:${p.documentId}`).sort();
    expect(pairs).toEqual(
      ["alice:D1", "alice:DP", "bob:DP", "carla:D0", "carla:D1", "carla:D2", "carla:DP"].sort(),
    );
  });

  it("rileva i cicli nell'albero delle cartelle", () => {
    const r = new PermissionResolver(
      snapshot([], {
        folders: [
          { id: "F1", spaceId: "S", parentId: "F2" },
          { id: "F2", spaceId: "S", parentId: "F1" },
        ],
      }),
    );
    expect(() => r.check("alice", doc("D1"), "read")).toThrow(/ciclo/);
  });
});
