import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/client.ts";
import { aclEntry, chunk, EMBEDDING_DIMENSIONS, folder } from "../src/schema.ts";
import { addDocument, addFolder, addSpace, addUser, appDb, createOrg, pgErrorOf } from "./helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

let orgId: string;
beforeAll(async () => {
  orgId = await createOrg(db, "Schema");
});

function unitVector(i: number) {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[i] = 1;
  return v;
}

describe("vincoli dello schema", () => {
  it("una cartella non può avere come padre una cartella di un altro space", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgId, async (tx) => {
        const s1 = await addSpace(tx, orgId, "s1");
        const s2 = await addSpace(tx, orgId, "s2");
        const f1 = await addFolder(tx, orgId, s1.id, "a");
        await tx.insert(folder).values({ orgId, spaceId: s2.id, parentId: f1.id, name: "b" });
      }),
    )).toMatch(/folder_parent_fk/);
  });

  it("due cartelle sorelle non possono avere lo stesso nome, anche alla radice", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgId, async (tx) => {
        const s = await addSpace(tx, orgId, "s3");
        await addFolder(tx, orgId, s.id, "uguale");
        await addFolder(tx, orgId, s.id, "uguale");
      }),
    )).toMatch(/folder_sibling_name_uq/);
  });

  it("una voce ACL deve avere esattamente un principale e una risorsa coerenti con il tipo", async () => {
    expect(await pgErrorOf(
      withOrg(db, orgId, async (tx) => {
        const s = await addSpace(tx, orgId, "s4");
        await tx.insert(aclEntry).values({
          orgId,
          principalType: "user",
          resourceType: "space",
          spaceId: s.id,
          permission: "read",
        });
      }),
    )).toMatch(/acl_entry_principal/);

    expect(await pgErrorOf(
      withOrg(db, orgId, async (tx) => {
        const s = await addSpace(tx, orgId, "s5");
        const u = await addUser(tx, orgId, "u5");
        const d = await addDocument(tx, orgId, s.id, "d.pdf");
        await tx.insert(aclEntry).values({
          orgId,
          principalType: "user",
          userId: u.id,
          resourceType: "space",
          spaceId: s.id,
          documentId: d.id,
          permission: "read",
        });
      }),
    )).toMatch(/acl_entry_resource/);
  });

  it("chunk: indice full-text in italiano e ricerca vettoriale con pgvector", async () => {
    const results = await withOrg(db, orgId, async (tx) => {
      const s = await addSpace(tx, orgId, "s6");
      const d = await addDocument(tx, orgId, s.id, "manuale.pdf");
      await tx.insert(chunk).values([
        { orgId, documentId: d.id, ordinal: 0, content: "Le fatture vengono emesse a fine mese", embedding: unitVector(0) },
        { orgId, documentId: d.id, ordinal: 1, content: "Il rinnovo dei contratti è annuale", embedding: unitVector(1) },
      ]);
      const fts = await tx
        .select({ ordinal: chunk.ordinal })
        .from(chunk)
        .where(sql`${chunk.tsv} @@ plainto_tsquery('italian', 'fattura')`);
      const query = `[${unitVector(1).join(",")}]`;
      const nearest = await tx
        .select({ ordinal: chunk.ordinal })
        .from(chunk)
        .orderBy(sql`${chunk.embedding} <=> ${query}::vector`)
        .limit(1);
      return { fts, nearest };
    });
    expect(results.fts).toEqual([{ ordinal: 0 }]);
    expect(results.nearest).toEqual([{ ordinal: 1 }]);
  });
});
