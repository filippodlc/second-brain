import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  FakeAdapter,
  hashedEmbedding,
  loadModelConfig,
  mapConcurrent,
  ModelGateway,
  ModelResponseError,
  Semaphore,
  type ModelCallRecord,
  type ProviderAdapter,
  type RouteTable,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";

function fakeRoutes(): RouteTable {
  return loadModelConfig({ MODELS_FAKE: "1" }).routes;
}

describe("ModelGateway", () => {
  it("instrada per compito, valida l'output strutturato e registra token e costo", async () => {
    const records: ModelCallRecord[] = [];
    const routes = fakeRoutes();
    routes.chunk_summary = { provider: "fake", model: "veloce", pricing: { inputPerMTok: 1_000_000, outputPerMTok: 0 } };
    const gw = new ModelGateway({
      adapters: [new FakeAdapter({ respond: () => ({ summary: "ok" }) })],
      routes,
      embeddingDimensions: 8,
      recorder: async (r) => void records.push(r),
    });
    const out = await gw.generateJson({ orgId: ORG, subject: "document:x" }, "chunk_summary", { system: "s", prompt: "abcd" }, z.object({ summary: z.string() }));
    expect(out).toEqual({ summary: "ok" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ task: "chunk_summary", model: "veloce", ok: true, subject: "document:x", inputTokens: 2 });
    expect(records[0]!.costUsd).toBe(2);
  });

  it("passa al modello di riserva quando il principale fallisce, e registra entrambi i tentativi", async () => {
    const records: ModelCallRecord[] = [];
    const failing: ProviderAdapter = {
      name: "rotto",
      async generateText() {
        throw new ModelResponseError("rifiutata");
      },
    };
    const routes = fakeRoutes();
    routes.folder_index = { provider: "rotto", model: "a", fallback: { provider: "fake", model: "b" } };
    const gw = new ModelGateway({
      adapters: [failing, new FakeAdapter({ text: () => "dal fallback" })],
      routes,
      embeddingDimensions: 8,
      recorder: async (r) => void records.push(r),
    });
    expect(await gw.generateText({ orgId: ORG }, "folder_index", { system: "", prompt: "x" })).toBe("dal fallback");
    expect(records.map((r) => [r.model, r.ok])).toEqual([["a", false], ["b", true]]);
  });

  it("usa le rotte personalizzate dell'organizzazione", async () => {
    const a = new FakeAdapter({ name: "a", text: () => "A" });
    const b = new FakeAdapter({ name: "b", text: () => "B" });
    const routes = fakeRoutes();
    routes.chat_answer = { provider: "a", model: "m" };
    const gw = new ModelGateway({
      adapters: [a, b, new FakeAdapter()],
      routes,
      embeddingDimensions: 8,
      orgRoutes: async (orgId) => (orgId === ORG ? { chat_answer: { provider: "b", model: "m2" } } : {}),
    });
    expect(await gw.generateText({ orgId: ORG }, "chat_answer", { system: "", prompt: "" })).toBe("B");
    expect(await gw.generateText({ orgId: "altra" }, "chat_answer", { system: "", prompt: "" })).toBe("A");
    expect(await gw.modelKey(ORG, "chat_answer")).toBe("b:m2");
  });

  it("rifiuta embedding con dimensioni diverse da quelle configurate", async () => {
    const wrong: ProviderAdapter = {
      name: "emb",
      async embed(_r, texts) {
        return { vectors: texts.map(() => [1, 2, 3]), usage: { inputTokens: 1, outputTokens: 0 } };
      },
    };
    const routes = fakeRoutes();
    routes.embedding = { provider: "emb", model: "e" };
    const gw = new ModelGateway({ adapters: [wrong, new FakeAdapter()], routes, embeddingDimensions: 4 });
    await expect(gw.embed({ orgId: ORG }, ["a"])).rejects.toThrow(/attese 4 dimensioni/);
  });

  it("calcola gli embedding a lotti mantenendo l'ordine", async () => {
    const gw = new ModelGateway({ adapters: [new FakeAdapter()], routes: fakeRoutes(), embeddingDimensions: 16, embeddingBatchSize: 2 });
    const texts = ["fatture", "contratti", "ferie", "rinnovi", "fatture"];
    const { vectors, model } = await gw.embed({ orgId: ORG }, texts);
    expect(vectors).toHaveLength(5);
    expect(vectors[0]).toEqual(vectors[4]);
    expect(vectors[0]).toEqual(hashedEmbedding("fatture", 16));
    expect(model).toBe("fake:fake-embedding");
  });

  it("rifiuta una rotta verso un fornitore non registrato", () => {
    const routes = fakeRoutes();
    routes.embedding = { provider: "inesistente", model: "x" };
    expect(() => new ModelGateway({ adapters: [new FakeAdapter()], routes, embeddingDimensions: 8 })).toThrow(/inesistente/);
  });

  it("limita le richieste concorrenti per organizzazione", async () => {
    let active = 0;
    let peak = 0;
    const slow: ProviderAdapter = {
      name: "lento",
      async generateText() {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return { text: "", usage: { inputTokens: 0, outputTokens: 0 } };
      },
    };
    const routes = fakeRoutes();
    routes.chunk_summary = { provider: "lento", model: "x" };
    const gw = new ModelGateway({ adapters: [slow, new FakeAdapter()], routes, embeddingDimensions: 8, maxConcurrentPerOrg: 3 });
    await Promise.all(Array.from({ length: 12 }, () => gw.generateText({ orgId: ORG }, "chunk_summary", { system: "", prompt: "" })));
    expect(peak).toBe(3);
  });
});

describe("configurazione", () => {
  it("con i fornitori reali richiede modello e dimensioni degli embedding", () => {
    expect(() => loadModelConfig({})).toThrow(/EMBEDDING_MODEL/);
    expect(() => loadModelConfig({ EMBEDDING_MODEL: "m" })).toThrow(/EMBEDDING_DIMENSIONS/);
    const c = loadModelConfig({ EMBEDDING_MODEL: "m", EMBEDDING_DIMENSIONS: "1536" });
    expect(c.embeddingDimensions).toBe(1536);
    expect(c.routes.chunk_summary.model).toBe("claude-haiku-5-5");
    expect(c.routes.chunk_summary.pricing).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.5 });
    expect(c.routes.concept_extraction.model).toBe("claude-sonnet-5-5");
    expect(c.routes.embedding).toMatchObject({ provider: "embeddings", model: "m" });
  });

  it("MODEL_ROUTES sostituisce le rotte per compito e viene validata", () => {
    const c = loadModelConfig({
      EMBEDDING_MODEL: "m",
      EMBEDDING_DIMENSIONS: "1024",
      MODEL_ROUTES: JSON.stringify({ chunk_summary: { provider: "openai-compatible", model: "qwen" } }),
    });
    expect(c.routes.chunk_summary).toMatchObject({ provider: "openai-compatible", model: "qwen" });
    expect(() =>
      loadModelConfig({ EMBEDDING_MODEL: "m", EMBEDDING_DIMENSIONS: "8", MODEL_ROUTES: JSON.stringify({ x: {} }) }),
    ).toThrow();
  });
});

describe("limitatore", () => {
  it("non supera mai il limite, anche con nuove richieste mentre una termina", async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let peak = 0;
    await mapConcurrent(Array.from({ length: 50 }, (_, i) => i), 50, (i) =>
      sem.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, i % 3));
        active--;
      }),
    );
    expect(peak).toBe(2);
  });
});
