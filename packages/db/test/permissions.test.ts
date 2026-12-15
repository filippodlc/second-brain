import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/client.ts";
import { createConcept, getConceptForUser, listVisibleConcepts } from "../src/repo/concepts.ts";
import { checkPermission, listReadableDocuments, refreshEffectiveRead } from "../src/repo/permissions.ts";
import { aclEntry, effectiveRead, groupMember } from "../src/schema.ts";
import { addDocument, addFolder, addGroup, addSpace, addUser, appDb, createOrg } from "./helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

/*
 * Organizzazione con:
 *   - space HR privato, gruppo "hr" con read; cartella "stipendi" negata al gruppo,
 *     documento "buste-paga" concesso in scrittura a Paola
 *   - space Commerciale aperto a tutta l'organizzazione
 */
let orgId: string;
const ids = {} as Record<
  "anna" | "bruno" | "paola" | "owner" | "hr" | "hrSpace" | "comm" | "stipendi" | "regolamento" | "buste" | "listino",
  string
>;

beforeAll(async () => {
  orgId = await createOrg(db, "Permessi");
  await withOrg(db, orgId, async (tx) => {
    ids.anna = (await addUser(tx, orgId, "anna")).id;
    ids.bruno = (await addUser(tx, orgId, "bruno")).id;
    ids.paola = (await addUser(tx, orgId, "paola")).id;
    ids.owner = (await addUser(tx, orgId, "titolare", "owner")).id;
    ids.hr = (await addGroup(tx, orgId, "hr", [ids.anna, ids.paola])).id;
    ids.hrSpace = (await addSpace(tx, orgId, "hr")).id;
    ids.comm = (await addSpace(tx, orgId, "commerciale", "organization")).id;
    ids.stipendi = (await addFolder(tx, orgId, ids.hrSpace, "stipendi")).id;
    ids.regolamento = (await addDocument(tx, orgId, ids.hrSpace, "regolamento.pdf")).id;
    ids.buste = (await addDocument(tx, orgId, ids.hrSpace, "buste-paga.xlsx", ids.stipendi)).id;
    ids.listino = (await addDocument(tx, orgId, ids.comm, "listino.pdf")).id;
    await tx.insert(aclEntry).values([
      { orgId, principalType: "group", groupId: ids.hr, resourceType: "space", spaceId: ids.hrSpace, permission: "read" },
      { orgId, principalType: "group", groupId: ids.hr, resourceType: "folder", folderId: ids.stipendi, permission: "read", effect: "deny" },
      // stesso livello del deny di gruppo: la negazione vince, quindi serve una voce più specifica
      { orgId, principalType: "user", userId: ids.paola, resourceType: "document", documentId: ids.buste, permission: "write" },
    ]);
    await refreshEffectiveRead(tx);
  });
});

const readable = (userId: string) =>
  withOrg(db, orgId, async (tx) => (await listReadableDocuments(tx, userId)).map((d) => d.name).sort());

describe("permessi effettivi su PostgreSQL", () => {
  it("ogni utente vede solo i documenti consentiti", async () => {
    expect(await readable(ids.anna)).toEqual(["listino.pdf", "regolamento.pdf"]);
    expect(await readable(ids.paola)).toEqual(["buste-paga.xlsx", "listino.pdf", "regolamento.pdf"]);
    expect(await readable(ids.bruno)).toEqual(["listino.pdf"]);
    expect(await readable(ids.owner)).toEqual(["buste-paga.xlsx", "listino.pdf", "regolamento.pdf"]);
  });

  it("checkPermission valuta anche write e admin", async () => {
    const r = await withOrg(db, orgId, async (tx) => ({
      paolaWrite: await checkPermission(tx, ids.paola, { type: "document", id: ids.buste }, "write"),
      annaWrite: await checkPermission(tx, ids.anna, { type: "document", id: ids.regolamento }, "write"),
    }));
    expect(r.paolaWrite.allowed).toBe(true);
    expect(r.annaWrite.allowed).toBe(false);
  });

  it("uscire da un gruppo toglie l'accesso dopo il ricalcolo", async () => {
    await withOrg(db, orgId, async (tx) => {
      await tx
        .delete(groupMember)
        .where(and(eq(groupMember.groupId, ids.hr), eq(groupMember.userId, ids.anna)));
      await refreshEffectiveRead(tx);
    });
    expect(await readable(ids.anna)).toEqual(["listino.pdf"]);
    await withOrg(db, orgId, async (tx) => {
      await tx.insert(groupMember).values({ orgId, groupId: ids.hr, userId: ids.anna });
      await refreshEffectiveRead(tx);
    });
    expect(await readable(ids.anna)).toEqual(["listino.pdf", "regolamento.pdf"]);
  });

  it("il ricalcolo incrementale tocca solo i documenti indicati", async () => {
    const nuovo = await withOrg(db, orgId, async (tx) => {
      const d = await addDocument(tx, orgId, ids.hrSpace, "ferie.pdf");
      await refreshEffectiveRead(tx, { documentIds: [d.id] });
      return d.id;
    });
    const rows = await withOrg(db, orgId, (tx) =>
      tx.select().from(effectiveRead).where(eq(effectiveRead.documentId, nuovo)),
    );
    expect(rows.map((r) => r.userId).sort()).toEqual([ids.anna, ids.owner, ids.paola].sort());
  });
});

describe("visibilità dei concept", () => {
  it("un concept è visibile solo a chi può leggere tutte le sue fonti", async () => {
    const conceptId = await withOrg(db, orgId, async (tx) => {
      const c = await createConcept(tx, {
        spaceId: ids.hrSpace,
        path: "politiche/retribuzione.md",
        frontmatter: {
          type: "Processo",
          title: "Politica retributiva",
          sources: [
            { id: "reg", resource: `doc://${ids.regolamento}` },
            { id: "buste", resource: `doc://${ids.buste}` },
          ],
        },
        body: "Gli stipendi si pagano il 27 [^reg] secondo le tabelle [^buste].",
        generatedBy: "second-brain/0.1.0",
        sources: [
          { sourceKey: "reg", documentId: ids.regolamento },
          { sourceKey: "buste", documentId: ids.buste, locator: { page: 2 } },
        ],
      });
      return c.id;
    });

    const visibleTo = (userId: string) =>
      withOrg(db, orgId, async (tx) => (await listVisibleConcepts(tx, userId)).map((c) => c.id));
    expect(await visibleTo(ids.paola)).toContain(conceptId);
    expect(await visibleTo(ids.anna)).not.toContain(conceptId);
    expect(await visibleTo(ids.bruno)).not.toContain(conceptId);

    const forAnna = await withOrg(db, orgId, (tx) => getConceptForUser(tx, ids.anna, conceptId));
    expect(forAnna).toBeNull();
    const forPaola = await withOrg(db, orgId, (tx) => getConceptForUser(tx, ids.paola, conceptId));
    expect(forPaola?.sources).toHaveLength(2);
  });

  it("un concept senza fonti documento non è visibile a nessuno", async () => {
    const id = await withOrg(db, orgId, async (tx) => {
      const c = await createConcept(tx, {
        spaceId: ids.comm,
        path: "glossario/margine.md",
        frontmatter: { type: "Glossario", title: "Margine" },
        body: "Definizione senza fonti.",
        generatedBy: "second-brain/0.1.0",
        sources: [],
      });
      return c.id;
    });
    const all = await withOrg(db, orgId, async (tx) => (await listVisibleConcepts(tx, ids.owner)).map((c) => c.id));
    expect(all).not.toContain(id);
  });
});
