import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, inject, it } from "vitest";
import { createConcept, createDb, refreshEffectiveRead, schema, withOrg } from "@sb/db";
import { eq } from "drizzle-orm";
import { handleStaleScan } from "../src/stale.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());

describe("job concepts.stale_scan", () => {
  it("senza orgId accoda una scansione per ogni organizzazione; con orgId segna i concept scaduti", async () => {
    const orgId = randomUUID();
    let conceptId = "";
    await withOrg(db, orgId, async (tx) => {
      await tx.insert(schema.organization).values({ id: orgId, name: "Scadenze", slug: `scadenze-${orgId}` });
      await tx.insert(schema.appUser).values({ orgId, email: "o@x.it", displayName: "o", role: "owner" });
      const [s] = await tx.insert(schema.space).values({ orgId, name: "Aperto", slug: "aperto", visibility: "organization" }).returning();
      const [d] = await tx
        .insert(schema.document)
        .values({ orgId, spaceId: s!.id, name: "a.md", mimeType: "text/markdown", sizeBytes: 1, contentHash: "h", storageKey: "k", status: "ready" })
        .returning();
      await refreshEffectiveRead(tx);
      const c = await createConcept(tx, {
        spaceId: s!.id,
        path: "vecchio.md",
        generatedBy: "second-brain/0.2.0",
        body: "Testo. [^a]",
        frontmatter: { type: "Processo", title: "Vecchio", sources: [{ id: "a", resource: `doc://${d!.id}` }] },
        sources: [{ sourceKey: "a", documentId: d!.id }],
      });
      conceptId = c.id;
      // generato 400 giorni fa, senza stale_after: scade solo con la scadenza predefinita
      await tx.update(schema.conceptVersion).set({ generatedAt: new Date(Date.now() - 400 * 86_400_000) }).where(eq(schema.conceptVersion.conceptId, c.id));
    });

    const queued: string[] = [];
    const deps = { db, enqueue: async (id: string) => void queued.push(id) };
    const fanout = await handleStaleScan(deps, {});
    expect(queued).toContain(orgId);
    expect(fanout).toMatchObject({ fanout: queued.length });

    expect(await handleStaleScan(deps, { orgId })).toEqual({ orgId, marked: 0, cleared: 0 });
    expect(await handleStaleScan({ ...deps, defaultDays: 365 }, { orgId })).toEqual({ orgId, marked: 1, cleared: 0 });
    const [c] = await withOrg(db, orgId, (tx) => tx.select({ staleSince: schema.concept.staleSince }).from(schema.concept).where(eq(schema.concept.id, conceptId)));
    expect(c!.staleSince).not.toBeNull();
    // senza scadenza predefinita il concept non è più scaduto
    expect(await handleStaleScan(deps, { orgId })).toEqual({ orgId, marked: 0, cleared: 1 });
  });
});
