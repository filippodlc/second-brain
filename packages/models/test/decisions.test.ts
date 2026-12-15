import { describe, expect, it } from "vitest";
import { DecisionsAdapter, FakeAdapter, loadModelConfig, ModelGateway, type ModelCallRecord } from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";
const question = { type: "noul" as const, instructions: "Il passaggio sostiene l'affermazione?" };

function mockFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("DecisionsAdapter", () => {
  it("invia stato e domande all'API decisions e legge probabilità e token", async () => {
    const { fn, calls } = mockFetch({
      model: "typesafe/jev-1.14",
      answers: {
        sostenuta: { type: "noul", noul: 0.93 },
        tipo: { type: "choice", choice: "sintesi", confidence: 0.7, probabilities: { sintesi: 0.7, semplice: 0.3 } },
      },
      usage: { input_tokens: 120, output_tokens: 0 },
    });
    const adapter = new DecisionsAdapter({ url: "https://decisions.example/v1/decisions", apiKey: "k", fetch: fn });
    const res = await adapter.decide(
      { provider: "decisions", model: "typesafe/jev-1.14" },
      {
        state: { affermazione: "a", passaggio: "b" },
        questions: { sostenuta: question, tipo: { type: "choice", instructions: "?", criteria: { semplice: null, sintesi: null } } },
      },
    );
    expect(res.answers.sostenuta).toEqual({ type: "noul", yes: 0.93 });
    expect(res.answers.tipo).toMatchObject({ choice: "sintesi", probabilities: { sintesi: 0.7 } });
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 0 });
    expect(calls[0]!.url).toBe("https://decisions.example/v1/decisions");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer k");
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ model: "typesafe/jev-1.14", state: { affermazione: "a" } });
  });

  it("errore HTTP e risposta incompleta falliscono", async () => {
    const route = { provider: "decisions", model: "m" };
    const req = { state: "x", questions: { q: question } };
    await expect(new DecisionsAdapter({ url: "u", fetch: mockFetch({ error: "x" }, 429).fn }).decide(route, req)).rejects.toThrow(/HTTP 429/);
    await expect(new DecisionsAdapter({ url: "u", fetch: mockFetch({ answers: {} }).fn }).decide(route, req)).rejects.toThrow(/manca la risposta/);
  });
});

describe("ModelGateway.decide", () => {
  it("instrada il compito decisionale, registra il costo e rifiuta probabilità fuori scala", async () => {
    const records: ModelCallRecord[] = [];
    const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
    routes.citation_prefilter = { provider: "fake", model: "jev", pricing: { inputPerMTok: 0.042, outputPerMTok: 0 } };
    let yes = 0.8;
    const gw = new ModelGateway({
      adapters: [new FakeAdapter({ decide: () => ({ q: { type: "noul", yes } }) })],
      routes,
      embeddingDimensions: 8,
      recorder: async (r) => void records.push(r),
    });
    expect(await gw.decide({ orgId: ORG }, "citation_prefilter", { state: "abcd", questions: { q: question } })).toEqual({ q: { type: "noul", yes: 0.8 } });
    expect(records[0]).toMatchObject({ task: "citation_prefilter", model: "jev", ok: true });
    yes = 1.4;
    await expect(gw.decide({ orgId: ORG }, "citation_prefilter", { state: "x", questions: { q: question } })).rejects.toThrow(/non valida/);
  });

  it("un compito con provider none è disattivato: enabled() false, nessun adattatore richiesto", async () => {
    const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
    routes.query_routing = { provider: "none", model: "none" };
    const gw = new ModelGateway({ adapters: [new FakeAdapter()], routes, embeddingDimensions: 8 });
    expect(await gw.enabled(ORG, "query_routing")).toBe(false);
    expect(await gw.enabled(ORG, "chat_answer")).toBe(true);
    await expect(gw.decide({ orgId: ORG }, "query_routing", { state: "x", questions: { q: question } })).rejects.toThrow(/disattivato/);
  });

  it("configurazione reale: decisioni disattivate senza chiave, Jev con DECISIONS_API_KEY", () => {
    const env = { EMBEDDING_MODEL: "e", EMBEDDING_DIMENSIONS: "1024" };
    expect(loadModelConfig(env).routes.citation_prefilter.provider).toBe("none");
    const on = loadModelConfig({ ...env, DECISIONS_API_KEY: "k" }).routes;
    expect(on.query_routing).toMatchObject({ provider: "decisions", model: "typesafe/jev-1.14", pricing: { inputPerMTok: 0.042 } });
    expect(on.chat_answer_fast.model).toBe("claude-haiku-5-5");
    expect(on.eval_judge.model).not.toBe(on.chat_answer.model);
  });
});
