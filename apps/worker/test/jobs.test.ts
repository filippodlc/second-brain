import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, inject } from "vitest";
import { createDb, schema, withOrg } from "@sb/db";
import { handleRefreshPermissions } from "../src/jobs.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());

describe("job permissions.refresh", () => {
  it("ricalcola effective_read per l'organizzazione indicata", async () => {
    const orgId = randomUUID();
    await withOrg(db, orgId, async (tx) => {
      await tx.insert(schema.organization).values({ id: orgId, name: "Worker", slug: `worker-${orgId}` });
      await tx.insert(schema.appUser).values({ orgId, email: "w@x.it", displayName: "w" });
      const [s] = await tx
        .insert(schema.space)
        .values({ orgId, name: "Aperto", slug: "aperto", visibility: "organization" })
        .returning();
      await tx.insert(schema.document).values({
        orgId, spaceId: s!.id, name: "a.pdf", mimeType: "application/pdf", sizeBytes: 1, contentHash: "h", storageKey: "k",
      });
    });
    expect(await handleRefreshPermissions(db, { orgId })).toEqual({ rows: 1 });
  });

  it("rifiuta un payload non valido", async () => {
    await expect(handleRefreshPermissions(db, { orgId: "x" })).rejects.toThrow();
  });
});
