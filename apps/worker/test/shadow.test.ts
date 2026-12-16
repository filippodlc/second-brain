import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { fakeAnsweringResponder, fakeDecider, shadowRecorderFor } from "@sb/answering";
import { listShadowSamples, schema, withOrg } from "@sb/db";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { handleShadowCompare } from "../src/shadow.ts";
import { appDb, ownerDb } from "../../../packages/db/test/helpers.ts";

const { db, pool } = appDb();
const owner = ownerDb();
afterAll(async () => {
  await pool.end();
  await owner.pool.end();
});

describe("job models.shadow_compare", () => {
  it("salva le coppie dello shadow, confronta i testi con il giudice fisso e cancella i campioni scaduti", async () => {
    const orgId = randomUUID();
    await withOrg(db, orgId, (tx) => tx.insert(schema.organization).values({ id: orgId, name: "Shadow", slug: `shadow-${orgId}` }));

    const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
    routes.chunk_summary = { provider: "fake", model: "attuale", shadow: { provider: "candidato", model: "nuovo", rate: 1 } };
    routes.citation_judge = { provider: "fake", model: "attuale", shadow: { provider: "candidato", model: "nuovo", rate: 1 } };
    const gateway = new ModelGateway({
      adapters: [
        new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider }),
        // il candidato riassume peggio e dà un altro verdetto
        new FakeAdapter({ name: "candidato", respond: (task) => (task === "chunk_summary" ? { summary: "Testo." } : { verdict: "not_found", confidence: 0.9, evidence: "" }) }),
      ],
      routes,
      embeddingDimensions: 16,
      shadowRecorder: shadowRecorderFor(db),
    });
    const ctx = { orgId, subject: "document:x" };
    await gateway.generateJson(ctx, "chunk_summary", { system: "s", prompt: '<documento nome="a">\nIl canone annuo è di 120.000 euro e si paga in rate trimestrali.\n</documento>' }, z.object({ summary: z.string() }));
    await gateway.generateJson(
      ctx,
      "citation_judge",
      { system: "s", prompt: "<affermazione>\nIl canone è di 120.000 euro.\n</affermazione>\n<passaggio>\nIl canone annuo è di 120.000 euro.\n</passaggio>" },
      z.object({ verdict: z.string() }).passthrough(),
    );
    await gateway.drainShadows();

    // i verdetti si confrontano subito, i testi aspettano il giudice
    let samples = await withOrg(db, orgId, (tx) => listShadowSamples(tx));
    expect(samples).toHaveLength(2);
    const judge = samples.find((s) => s.task === "citation_judge")!;
    expect(judge.comparison).toMatchObject({ agree: false, method: "field" });
    expect(samples.find((s) => s.task === "chunk_summary")!.comparison).toBeNull();

    const queued: string[] = [];
    const deps = { db, gateway, retentionDays: 30, enqueue: async (id: string) => void queued.push(id) };
    expect(await handleShadowCompare(deps, {})).toMatchObject({ fanout: queued.length });
    expect(queued).toContain(orgId);
    expect(await handleShadowCompare(deps, { orgId })).toEqual({ orgId, compared: 1, failed: 0, purged: 0 });
    samples = await withOrg(db, orgId, (tx) => listShadowSamples(tx));
    expect(samples.find((s) => s.task === "chunk_summary")!.comparison).toMatchObject({ method: "judge", preferred: "primary", agree: false });

    // un campione oltre la conservazione si cancella: contiene testo dei documenti
    await withOrg(owner.db, orgId, (tx) =>
      tx.update(schema.modelShadowSample).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(schema.modelShadowSample.id, judge.id)),
    );
    expect(await handleShadowCompare(deps, { orgId })).toEqual({ orgId, compared: 0, failed: 0, purged: 1 });
  });
});
