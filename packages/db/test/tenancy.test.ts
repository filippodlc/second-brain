import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/client.ts";
import { audit } from "../src/repo/audit.ts";
import { auditLog, document, folder, organization, space } from "../src/schema.ts";
import { addDocument, addSpace, addUser, appDb, createOrg, pgErrorOf } from "./helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

let orgA: string;
let orgB: string;
let spaceA: string;

beforeAll(async () => {
  orgA = await createOrg(db, "Alfa");
  orgB = await createOrg(db, "Beta");
  await withOrg(db, orgA, async (tx) => {
    spaceA = (await addSpace(tx, orgA, "commerciale")).id;
    await addDocument(tx, orgA, spaceA, "listino.pdf");
  });
  await withOrg(db, orgB, async (tx) => {
    const s = await addSpace(tx, orgB, "commerciale");
    await addDocument(tx, orgB, s.id, "contratto.pdf");
  });
});

describe("row-level security per tenant", () => {
  it("ogni organizzazione vede solo le proprie righe", async () => {
    const docsA = await withOrg(db, orgA, (tx) => tx.select().from(document));
    const docsB = await withOrg(db, orgB, (tx) => tx.select().from(document));
    expect(docsA.map((d) => d.name)).toEqual(["listino.pdf"]);
    expect(docsB.map((d) => d.name)).toEqual(["contratto.pdf"]);
    const orgs = await withOrg(db, orgA, (tx) => tx.select().from(organization));
    expect(orgs.map((o) => o.id)).toEqual([orgA]);
  });

  it("senza organizzazione impostata non si vede nulla", async () => {
    const rows = await db.select().from(document);
    expect(rows).toEqual([]);
  });

  it("non si possono scrivere righe con l'org_id di un'altra organizzazione", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgA, (tx) => tx.insert(space).values({ orgId: orgB, name: "x", slug: "intrusione" })),
    )).toMatch(/row-level security/);
  });

  it("non si possono aggiornare o cancellare righe di un'altra organizzazione", async () => {
    const updated = await withOrg(db, orgB, (tx) =>
      tx.update(space).set({ name: "rubato" }).where(eq(space.id, spaceA)).returning(),
    );
    expect(updated).toEqual([]);
    const deleted = await withOrg(db, orgB, (tx) => tx.delete(space).where(eq(space.id, spaceA)).returning());
    expect(deleted).toEqual([]);
  });

  it("le chiavi esterne impediscono di riferirsi a righe di un'altra organizzazione", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgB, (tx) => tx.insert(folder).values({ orgId: orgB, spaceId: spaceA, name: "ponte" })),
    )).toMatch(/foreign key/);
  });

  it("il ruolo applicativo non può disattivare la row-level security", async () => {
    expect(await pgErrorOf(db.execute(sql`alter table document disable row level security`))).toMatch(/must be owner/);
    await expect(db.execute(sql`set row_security = off; select count(*) from document`)).rejects.toThrow();
  });

  it("withOrg rifiuta un org_id non valido", async () => {
    expect(await pgErrorOf(withOrg(db, "' or 1=1 --", async () => 1))).toMatch(/org_id non valido/);
  });

  it("l'audit si può scrivere e leggere ma non modificare", async () => {
    await withOrg(db, orgA, async (tx) => {
      const u = await addUser(tx, orgA, "auditor");
      await audit(tx, { actor: `human:${u.id}`, action: "acl.grant", resourceType: "space", resourceId: spaceA });
    });
    const rows = await withOrg(db, orgA, (tx) => tx.select().from(auditLog));
    expect(rows).toHaveLength(1);
    expect(await pgErrorOf(withOrg(db, orgA, (tx) => tx.update(auditLog).set({ action: "x" })))).toMatch(/permission denied/);
    expect(await pgErrorOf(withOrg(db, orgA, (tx) => tx.delete(auditLog)))).toMatch(/permission denied/);
  });

  it("un'organizzazione nuova si crea solo con il proprio id impostato", async () => {
    const id = randomUUID();
    expect(await pgErrorOf(
      withOrg(db, orgA, (tx) => tx.insert(organization).values({ id, name: "Gamma", slug: `gamma-${id}` })),
    )).toMatch(/row-level security/);
  });
});
