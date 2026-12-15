import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/client.ts";
import {
  ConceptConflictError,
  createConcept,
  HumanEditedConceptError,
  InvalidConceptError,
  updateConcept,
} from "../src/repo/concepts.ts";
import { conceptSource, conceptVersion, document } from "../src/schema.ts";
import { addDocument, addSpace, addUser, appDb, createOrg, pgErrorOf } from "./helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

let orgId: string;
let spaceId: string;
let docId: string;
let userId: string;

beforeAll(async () => {
  orgId = await createOrg(db, "Concept");
  await withOrg(db, orgId, async (tx) => {
    spaceId = (await addSpace(tx, orgId, "tecnico", "organization")).id;
    docId = (await addDocument(tx, orgId, spaceId, "manuale.pdf")).id;
    userId = (await addUser(tx, orgId, "revisore")).id;
  });
});

const content = (n: number, generatedBy = "second-brain/0.1.0") => ({
  frontmatter: { type: "Processo", title: `Installazione v${n}`, sources: [{ id: "man", resource: `doc://${docId}` }] },
  body: `Passo ${n} [^man]`,
  generatedBy,
  sources: [{ sourceKey: "man", documentId: docId, locator: { page: n } }],
});

describe("concept versionati", () => {
  it("crea la versione 1 con le fonti e l'hash del documento letto", async () => {
    const c = await withOrg(db, orgId, (tx) =>
      createConcept(tx, { spaceId, path: "processi/installazione.md", ...content(1) }),
    );
    expect(c.currentVersion).toBe(1);
    expect(c.title).toBe("Installazione v1");
    const [src] = await withOrg(db, orgId, (tx) =>
      tx.select().from(conceptSource).where(eq(conceptSource.conceptId, c.id)),
    );
    const [doc] = await withOrg(db, orgId, (tx) => tx.select().from(document).where(eq(document.id, docId)));
    expect(src?.documentHash).toBe(doc?.contentHash);
    expect(src?.verificationStatus).toBe("unverified");
  });

  it("ogni aggiornamento crea una nuova versione e conserva le precedenti", async () => {
    const c = await withOrg(db, orgId, (tx) => createConcept(tx, { spaceId, path: "processi/backup.md", ...content(1) }));
    const updated = await withOrg(db, orgId, (tx) => updateConcept(tx, c.id, 1, content(2)));
    expect(updated.currentVersion).toBe(2);
    const versions = await withOrg(db, orgId, (tx) =>
      tx.select().from(conceptVersion).where(eq(conceptVersion.conceptId, c.id)).orderBy(conceptVersion.version),
    );
    expect(versions.map((v) => v.body)).toEqual(["Passo 1 [^man]", "Passo 2 [^man]"]);
  });

  it("il controllo ottimistico rifiuta un aggiornamento basato su una versione vecchia", async () => {
    const c = await withOrg(db, orgId, (tx) => createConcept(tx, { spaceId, path: "processi/rete.md", ...content(1) }));
    await withOrg(db, orgId, (tx) => updateConcept(tx, c.id, 1, content(2)));
    await expect(withOrg(db, orgId, (tx) => updateConcept(tx, c.id, 1, content(3)))).rejects.toBeInstanceOf(
      ConceptConflictError,
    );
  });

  it("una rigenerazione automatica non sovrascrive una correzione umana", async () => {
    const c = await withOrg(db, orgId, (tx) => createConcept(tx, { spaceId, path: "processi/vpn.md", ...content(1) }));
    const human = await withOrg(db, orgId, (tx) => updateConcept(tx, c.id, 1, content(2, `human:${userId}`)));
    expect(human.humanEdited).toBe(true);
    await expect(withOrg(db, orgId, (tx) => updateConcept(tx, c.id, 2, content(3)))).rejects.toBeInstanceOf(
      HumanEditedConceptError,
    );
    const forced = await withOrg(db, orgId, (tx) =>
      updateConcept(tx, c.id, 2, { ...content(3), overrideHumanEdit: true }),
    );
    expect(forced.currentVersion).toBe(3);
  });

  it("rifiuta frontmatter OKF non valido e fonti incoerenti con il frontmatter", async () => {
    await expect(
      withOrg(db, orgId, (tx) =>
        createConcept(tx, { spaceId, path: "x.md", ...content(1), frontmatter: { title: "senza type" } as never }),
      ),
    ).rejects.toBeInstanceOf(InvalidConceptError);
    expect(await pgErrorOf(
      withOrg(db, orgId, (tx) => createConcept(tx, { spaceId, path: "y.md", ...content(1), sources: [] })),
    )).toMatch(/mancanti: man/);
  });

  it("accetta una fonte di tipo nota firmata da un utente", async () => {
    const c = await withOrg(db, orgId, (tx) =>
      createConcept(tx, {
        spaceId,
        path: "processi/ferie.md",
        frontmatter: {
          type: "Processo",
          sources: [
            { id: "man", resource: `doc://${docId}` },
            { id: "nota", resource: `human:${userId}` },
          ],
        },
        body: "Dal 2027 le ferie si chiedono dal portale [^nota].",
        generatedBy: `human:${userId}`,
        sources: [
          { sourceKey: "man", documentId: docId },
          { sourceKey: "nota", kind: "note", noteText: "Cambiato a marzo", noteAuthorId: userId },
        ],
      }),
    );
    expect(c.humanEdited).toBe(true);
  });

  it("il percorso del concept deve essere un file .md relativo", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgId, (tx) => createConcept(tx, { spaceId, path: "/assoluto.txt", ...content(1) })),
    )).toMatch(/concept_path_md/);
  });
});
