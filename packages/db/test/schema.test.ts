import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withOrg } from "../src/client.ts";
import { embeddingDistance, embeddingFilter } from "../src/embedding-index.ts";
import { aclEntry, chunk, folder } from "../src/schema.ts";
import { addDocument, addFolder, addSpace, addUser, appDb, createOrg, pgErrorOf, TEST_EMBEDDING_DIMENSIONS } from "./helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

let orgId: string;
beforeAll(async () => {
  orgId = await createOrg(db, "Schema");
});

function unitVector(i: number) {
  const v = new Array<number>(TEST_EMBEDDING_DIMENSIONS).fill(0);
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
        { orgId, documentId: d.id, ordinal: 0, content: "Le fatture vengono emesse a fine mese", contentHash: "a", embedding: unitVector(0) },
        { orgId, documentId: d.id, ordinal: 1, content: "Il rinnovo dei contratti è annuale", contentHash: "b", embedding: unitVector(1) },
        // embedding di un altro modello con altre dimensioni: escluso dal filtro
        { orgId, documentId: d.id, ordinal: 2, content: "Altro modello", contentHash: "c", embedding: [1, 0, 0] },
      ]);
      const fts = await tx
        .select({ ordinal: chunk.ordinal })
        .from(chunk)
        .where(sql`${chunk.tsv} @@ plainto_tsquery('italian', 'fattura')`);
      const nearest = await tx
        .select({ ordinal: chunk.ordinal })
        .from(chunk)
        .where(embeddingFilter(TEST_EMBEDDING_DIMENSIONS))
        .orderBy(embeddingDistance(TEST_EMBEDDING_DIMENSIONS, unitVector(1)))
        .limit(1);
      // con la scansione sequenziale disattivata, il piano deve usare l'indice HNSW parziale
      await tx.execute(sql`set local enable_seqscan = off`);
      const plan = await tx.execute<{ "QUERY PLAN": string }>(
        sql`explain select id from ${chunk} where ${embeddingFilter(TEST_EMBEDDING_DIMENSIONS)}
            order by ${embeddingDistance(TEST_EMBEDDING_DIMENSIONS, unitVector(1))} limit 1`,
      );
      return { fts, nearest, plan: plan.rows.map((r) => r["QUERY PLAN"]).join("\n") };
    });
    expect(results.fts).toEqual([{ ordinal: 0 }]);
    expect(results.nearest).toEqual([{ ordinal: 1 }]);
    expect(results.plan).toContain(`chunk_embedding_${TEST_EMBEDDING_DIMENSIONS}_idx`);
  });
});
