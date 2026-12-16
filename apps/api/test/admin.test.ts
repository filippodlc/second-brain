import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { fakeAnsweringResponder, fakeDecider, orgRoutesFromDb, shadowRecorderFor } from "@sb/answering";
import { createDb, recordModelCall, refreshEffectiveRead, schema, withOrg } from "@sb/db";
import { FakeAdapter, hashedEmbedding, loadModelConfig, ModelGateway } from "@sb/models";
import { eq } from "drizzle-orm";
import { createApp, devHeaderAuth } from "../src/app.ts";

const { db, pool } = createDb(inject("appUrl"));
afterAll(() => pool.end());

const DIMS = 16;
// il candidato risponde come il principale, ma con un testo riconoscibile
const candidate = new FakeAdapter({
  name: "candidato",
  respond: (task, req) => {
    const out = fakeAnsweringResponder(task, req) as Record<string, unknown>;
    return task === "chat_answer_fast" || task === "chat_answer" ? { ...out, answer: `${String(out.answer)} (candidato)` } : out;
  },
  decide: fakeDecider,
});
const gateway = new ModelGateway({
  adapters: [new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider }), candidate],
  routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
  embeddingDimensions: DIMS,
  orgRoutes: orgRoutesFromDb(db, 0),
  recorder: (r) => recordModelCall(db, r),
  shadowRecorder: shadowRecorderFor(db),
});
const splits: unknown[] = [];
const queue = {
  indexDocument: async () => undefined,
  splitFolder: async (job: unknown) => void splits.push(job),
};
const app = createApp({ db, authenticate: devHeaderAuth, gateway, queue, folderSplitThreshold: 1 });

const ids: Record<string, string> = { org: randomUUID() };
const call = (user: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { "x-sb-org": ids.org!, "x-sb-user": user, "content-type": "application/json", ...init.headers } });
const put = (user: string, task: string, route: unknown) => call(user, `/v1/admin/model-routes/${task}`, { method: "PUT", body: JSON.stringify({ route }) });

beforeAll(async () => {
  const orgId = ids.org!;
  await withOrg(db, orgId, async (tx) => {
    await tx.insert(schema.organization).values({ id: orgId, name: "Admin", slug: `admin-${orgId}` });
    const user = async (name: string, role: "member" | "admin" | "owner" = "member") =>
      (await tx.insert(schema.appUser).values({ orgId, email: `${name}@x.it`, displayName: name, role }).returning())[0]!.id;
    ids.admin = await user("amministratrice", "admin");
    ids.member = await user("membro");
    const [s] = await tx.insert(schema.space).values({ orgId, name: "Aperto", slug: "aperto", visibility: "organization" }).returning();
    ids.space = s!.id;
    const [f] = await tx.insert(schema.folder).values({ orgId, spaceId: s!.id, name: "Archivio" }).returning();
    ids.folder = f!.id;
    const content = "La nota spese si presenta entro 30 giorni dalla fine della trasferta.";
    const [d] = await tx
      .insert(schema.document)
      .values({ orgId, spaceId: s!.id, folderId: f!.id, name: "spese.md", mimeType: "text/markdown", sizeBytes: 10, contentHash: "sha256:x", storageKey: "k", status: "ready", indexingMs: 1200, indexedAt: new Date() })
      .returning();
    await tx.insert(schema.chunk).values({
      orgId,
      documentId: d!.id,
      ordinal: 0,
      headingPath: ["Nota spese"],
      content,
      locator: { start: 0, end: content.length },
      contentHash: "h",
      embedding: hashedEmbedding(content, DIMS),
      embeddingModel: "fake:fake-embedding",
    });
    await refreshEffectiveRead(tx);
  });
});

describe("amministrazione: misure e prove di modelli", () => {
  it("solo owner e admin", async () => {
    for (const path of ["/v1/admin/metrics", "/v1/admin/models", "/v1/admin/models/shadow", "/v1/admin/model-routes"]) {
      expect((await call(ids.member!, path)).status).toBe(403);
    }
    expect((await put(ids.member!, "chat_answer", null)).status).toBe(403);
    expect((await call(ids.member!, "/v1/admin/folders/split", { method: "POST", body: JSON.stringify({ spaceId: ids.space }) })).status).toBe(403);
  });

  it("misure operative: volumi, tempi di indicizzazione, cartelle oltre la soglia", async () => {
    const res = await call(ids.admin!, "/v1/admin/metrics?days=7");
    expect(res.status).toBe(200);
    const m = (await res.json()) as {
      volumes: Record<string, number>;
      documentsByStatus: Record<string, number>;
      indexing: { p50Ms: number };
      largestFolders: Array<{ name: string; documents: number; overSplitThreshold: boolean }>;
    };
    expect(m.volumes).toMatchObject({ documents: 1, chunks: 1, users: 2, effective_read_rows: 2 });
    expect(m.documentsByStatus).toEqual({ ready: 1 });
    expect(m.indexing.p50Ms).toBe(1200);
    expect(m.largestFolders[0]).toMatchObject({ name: "Archivio", documents: 1, overSplitThreshold: false });
  });

  it("le rotte si validano: fornitori registrati, niente candidati per gli embedding, quote nell'intervallo", async () => {
    expect((await put(ids.admin!, "chat_answer", { provider: "fake", model: "x", shadow: { provider: "sconosciuto", model: "y", rate: 1 } })).status).toBe(400);
    expect((await put(ids.admin!, "embedding", { provider: "fake", model: "e", candidate: { provider: "candidato", model: "y", percent: 10 } })).status).toBe(400);
    expect((await put(ids.admin!, "chat_answer", { provider: "fake", model: "x", candidate: { provider: "candidato", model: "y", percent: 150 } })).status).toBe(400);
    expect((await put(ids.admin!, "chat_answer", { provider: "none", model: "none" })).status).toBe(400);
    expect((await put(ids.admin!, "inesistente", null)).status).toBe(404);
  });

  it("shadow: il candidato risponde in background sulle stesse domande, l'utente vede solo il principale", async () => {
    const route = { provider: "fake", model: "attuale", shadow: { provider: "candidato", model: "nuovo", rate: 1 } };
    for (const task of ["chat_answer", "chat_answer_fast"]) expect((await put(ids.admin!, task, route)).status).toBe(200);

    const ask = await call(ids.member!, "/v1/ask", { method: "POST", body: JSON.stringify({ question: "Entro quanti giorni si presenta la nota spese?" }) });
    const out = (await ask.json()) as { found: boolean; answer: string };
    expect(out.found).toBe(true);
    expect(out.answer).not.toContain("(candidato)");
    await gateway.drainShadows();

    const samples = (await (await call(ids.admin!, "/v1/admin/models/shadow")).json()) as {
      samples: Array<{ task: string; primaryModel: string; candidateModel: string; candidateOutput: { answer: string }; comparison: unknown }>;
    };
    expect(samples.samples).toHaveLength(1);
    expect(samples.samples[0]).toMatchObject({ primaryModel: "attuale", candidateModel: "nuovo", comparison: null });
    expect(samples.samples[0]!.candidateOutput.answer).toContain("(candidato)");

    const report = (await (await call(ids.admin!, "/v1/admin/models?days=1")).json()) as {
      calls: Array<{ model: string; variant: string }>;
      shadow: Array<{ candidateModel: string; samples: number }>;
    };
    expect(report.calls.some((r) => r.model === "nuovo" && r.variant === "shadow")).toBe(true);
    expect(report.shadow).toEqual([expect.objectContaining({ candidateModel: "nuovo", samples: 1 })]);
  });

  it("rilascio graduale: con il 100% risponde il candidato, e la chat registra il modello che ha risposto", async () => {
    const route = { provider: "fake", model: "attuale", candidate: { provider: "candidato", model: "nuovo", percent: 100 } };
    for (const task of ["chat_answer", "chat_answer_fast"]) expect((await put(ids.admin!, task, route)).status).toBe(200);
    const routes = (await (await call(ids.admin!, "/v1/admin/model-routes")).json()) as { routes: Record<string, { custom: boolean; candidate?: { percent: number } }> };
    expect(routes.routes.chat_answer).toMatchObject({ custom: true, candidate: { percent: 100 } });
    expect(routes.routes.chunk_summary!.custom).toBe(false);

    const conv = (await (await call(ids.member!, "/v1/conversations", { method: "POST", body: "{}" })).json()) as { conversation: { id: string } };
    const turn = (await (
      await call(ids.member!, `/v1/conversations/${conv.conversation.id}/messages`, { method: "POST", body: JSON.stringify({ content: "Entro quanti giorni si presenta la nota spese?" }) })
    ).json()) as { answer: { content: string; model: string } };
    expect(turn.answer.content).toContain("(candidato)");
    expect(turn.answer.model).toBe("candidato:nuovo");

    // tornare indietro è un'altra chiamata
    for (const task of ["chat_answer", "chat_answer_fast"]) expect((await put(ids.admin!, task, null)).status).toBe(200);
    const audit = await withOrg(db, ids.org!, (tx) => tx.select().from(schema.auditLog).where(eq(schema.auditLog.action, "model_route.set")));
    expect(audit).toHaveLength(6);
  });

  it("divisione manuale di una cartella", async () => {
    const res = await call(ids.admin!, "/v1/admin/folders/split", { method: "POST", body: JSON.stringify({ spaceId: ids.space, folderId: ids.folder }) });
    expect(res.status).toBe(202);
    expect(splits).toEqual([{ orgId: ids.org, spaceId: ids.space, folderId: ids.folder, force: true }]);
    const wrong = await call(ids.admin!, "/v1/admin/folders/split", { method: "POST", body: JSON.stringify({ spaceId: ids.space, folderId: randomUUID() }) });
    expect(wrong.status).toBe(404);
  });
});
