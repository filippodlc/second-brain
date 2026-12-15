import { sql } from "drizzle-orm";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createDb } from "../src/client.ts";
import { embeddingIndexName } from "../src/embedding-index.ts";
import { isVerified } from "../src/repo/search.ts";
import { TENANT_TABLES } from "../src/schema.ts";
import { TEST_EMBEDDING_DIMENSIONS } from "./helpers.ts";

const { db, pool } = createDb(inject("ownerUrl"));
afterAll(() => pool.end());

describe("schema di ricerca e fact checking", () => {
  it("ogni tabella dei tenant, claim_check compresa, ha la row-level security forzata", async () => {
    const res = await db.execute<{ relname: string; forced: boolean; enabled: boolean }>(sql`
      select relname, relforcerowsecurity as forced, relrowsecurity as enabled from pg_class
      where relname in (${sql.join(TENANT_TABLES.map((t) => sql`${t}`), sql`, `)})`);
    expect(res.rows).toHaveLength(TENANT_TABLES.length);
    expect(res.rows.filter((r) => !r.forced || !r.enabled).map((r) => r.relname)).toEqual([]);
    expect(TENANT_TABLES).toContain("claim_check");
  });

  it("indici HNSW per chunk e concept e indice full-text sulle versioni dei concept", async () => {
    const res = await db.execute<{ indexname: string }>(sql`select indexname from pg_indexes where schemaname = 'public'`);
    const names = res.rows.map((r) => r.indexname);
    expect(names).toEqual(
      expect.arrayContaining([
        embeddingIndexName(TEST_EMBEDDING_DIMENSIONS, "chunk"),
        embeddingIndexName(TEST_EMBEDDING_DIMENSIONS, "concept_version"),
        "concept_version_tsv_idx",
        "claim_check_outcome_idx",
      ]),
    );
  });

  it("una verifica vale solo se successiva all'ultima generazione", () => {
    const generated = { by: "second-brain/0.2.0", at: "2026-12-10T10:00:00Z" };
    expect(isVerified({ type: "x", generated, verified: { by: "process:factcheck", at: "2026-12-11T10:00:00Z" } })).toBe(true);
    expect(isVerified({ type: "x", generated, verified: { by: "process:factcheck", at: "2026-12-09T10:00:00Z" } })).toBe(false);
    expect(isVerified({ type: "x", generated, verified: [{ by: "process:factcheck", at: "2026-12-09T10:00:00Z" }, { by: "human:u", at: "2026-12-12T10:00:00Z" }] })).toBe(true);
    expect(isVerified({ type: "x", generated })).toBe(false);
  });
});
