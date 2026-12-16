import { ConverseCommand, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BedrockAdapter,
  createAdapters,
  FakeAdapter,
  loadModelConfig,
  ModelGateway,
  parseJsonText,
  rolloutBucket,
  type CallInfo,
  type ModelCallRecord,
  type ProviderAdapter,
  type RouteTable,
  type ShadowSample,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";

function routesWith(task: keyof RouteTable, route: RouteTable[keyof RouteTable]): RouteTable {
  const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
  routes[task] = route;
  return routes;
}

const named = (name: string, text: string) => new FakeAdapter({ name, text: () => text, respond: () => ({ verdict: text }) });

describe("rilascio graduale di un modello candidato", () => {
  it("assegna ogni utente sempre alla stessa parte, nella quota indicata", async () => {
    const routes = routesWith("chat_answer", {
      provider: "attuale",
      model: "a",
      candidate: { provider: "nuovo", model: "b", percent: 30 },
    });
    const gw = new ModelGateway({ adapters: [new FakeAdapter(), named("attuale", "A"), named("nuovo", "B")], routes, embeddingDimensions: 8 });
    const users = Array.from({ length: 400 }, (_, i) => `utente-${i}`);
    const first = await Promise.all(users.map((u) => gw.generateText({ orgId: ORG, actor: u }, "chat_answer", { system: "", prompt: "?" })));
    const share = first.filter((t) => t === "B").length / users.length;
    expect(share).toBeGreaterThan(0.22);
    expect(share).toBeLessThan(0.38);
    // stessa assegnazione alla seconda domanda
    const again = await Promise.all(users.map((u) => gw.generateText({ orgId: ORG, actor: u }, "chat_answer", { system: "", prompt: "?" })));
    expect(again).toEqual(first);
    expect(first.every((t, i) => (t === "B") === rolloutBucket(`chat_answer:${users[i]}`) < 30)).toBe(true);
  });

  it("se il candidato fallisce risponde il principale, e la chiamata dice chi ha risposto", async () => {
    const broken: ProviderAdapter = {
      name: "nuovo",
      async generateText() {
        throw new Error("non disponibile");
      },
    };
    const records: ModelCallRecord[] = [];
    const calls: CallInfo[] = [];
    const routes = routesWith("chat_answer", { provider: "attuale", model: "a", candidate: { provider: "nuovo", model: "b", percent: 100 } });
    const gw = new ModelGateway({
      adapters: [new FakeAdapter(), named("attuale", "A"), broken],
      routes,
      embeddingDimensions: 8,
      recorder: async (r) => void records.push(r),
    });
    const out = await gw.generateText({ orgId: ORG, actor: "u", onCall: (i) => calls.push(i) }, "chat_answer", { system: "", prompt: "?" });
    expect(out).toBe("A");
    expect(records.map((r) => [r.model, r.variant, r.ok])).toEqual([
      ["b", "candidate", false],
      ["a", "primary", true],
    ]);
    expect(calls).toEqual([{ task: "chat_answer", provider: "attuale", model: "a", variant: "primary" }]);
    expect(await gw.modelKey(ORG, "chat_answer", { orgId: ORG, actor: "u" })).toBe("nuovo:b");
    expect(await gw.modelKey(ORG, "chat_answer")).toBe("attuale:a");
  });
});

describe("esecuzione shadow", () => {
  it("ripete in background la stessa richiesta col candidato e salva la coppia, senza cambiare la risposta", async () => {
    const samples: ShadowSample[] = [];
    const records: ModelCallRecord[] = [];
    const candidate = named("nuovo", "supported");
    const routes = routesWith("citation_judge", {
      provider: "attuale",
      model: "a",
      shadow: { provider: "nuovo", model: "b", rate: 1, pricing: { inputPerMTok: 1, outputPerMTok: 1 } },
    });
    const gw = new ModelGateway({
      adapters: [new FakeAdapter(), named("attuale", "contradicted"), candidate],
      routes,
      embeddingDimensions: 8,
      recorder: async (r) => void records.push(r),
      shadowRecorder: async (s) => void samples.push(s),
    });
    const schema = z.object({ verdict: z.string() });
    const out = await gw.generateJson({ orgId: ORG, subject: "concept:x" }, "citation_judge", { system: "sys", prompt: "affermazione" }, schema);
    expect(out).toEqual({ verdict: "contradicted" });
    await gw.drainShadows();
    expect(candidate.calls).toHaveLength(1);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      task: "citation_judge",
      kind: "json",
      subject: "concept:x",
      request: { system: "sys", prompt: "affermazione" },
      primary: { model: "a", output: { verdict: "contradicted" } },
      candidate: { model: "b", output: { verdict: "supported" } },
    });
    expect(records.map((r) => r.variant)).toEqual(["primary", "shadow"]);
  });

  it("rispetta la quota e il limite di concorrenza, e un errore del candidato non tocca l'utente", async () => {
    const samples: ShadowSample[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: ProviderAdapter = {
      name: "nuovo",
      async generateText() {
        await gate;
        throw new Error("timeout del candidato");
      },
    };
    let n = 0;
    const routes = routesWith("chat_condense", { provider: "attuale", model: "a", shadow: { provider: "nuovo", model: "b", rate: 0.5 } });
    const gw = new ModelGateway({
      adapters: [new FakeAdapter(), named("attuale", "A"), slow],
      routes,
      embeddingDimensions: 8,
      shadowRecorder: async (s) => void samples.push(s),
      maxShadowConcurrentPerOrg: 2,
      // alterna: 0 (campione), 0.9 (niente)
      random: () => (n++ % 2 === 0 ? 0 : 0.9),
    });
    for (let i = 0; i < 8; i++) {
      expect(await gw.generateText({ orgId: ORG }, "chat_condense", { system: "", prompt: `${i}` })).toBe("A");
    }
    release();
    await gw.drainShadows();
    // 4 campioni estratti, ma solo 2 alla volta: gli altri si saltano invece di accodarsi
    expect(samples).toHaveLength(2);
    expect(samples.every((s) => s.candidate.error === "timeout del candidato" && s.candidate.output === null)).toBe(true);
  });
});

describe("fornitori di terze parti", () => {
  it("MODEL_PROVIDERS registra più servizi con nomi propri, con la chiave letta dalla variabile indicata", () => {
    const env = {
      MODELS_FAKE: "1",
      MODEL_ROUTES: JSON.stringify({
        chat_answer: { provider: "fake", model: "x", shadow: { provider: "gemini", model: "gemini-3-pro", rate: 0.1 } },
        chat_answer_fast: { provider: "fake", model: "y", candidate: { provider: "deepseek-eu", model: "deepseek-v4", percent: 10 } },
      }),
      MODEL_PROVIDERS: JSON.stringify({
        gemini: { type: "openai-compatible", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKeyEnv: "GEMINI_API_KEY" },
        "deepseek-eu": { type: "bedrock", region: "eu-west-1" },
      }),
      GEMINI_API_KEY: "k",
    };
    const config = loadModelConfig(env);
    const names = createAdapters(config, env).map((a) => a.name).sort();
    expect(names).toEqual(["deepseek-eu", "fake", "gemini"]);
    expect(() => createAdapters(config, { ...env, GEMINI_API_KEY: undefined })).toThrow(/GEMINI_API_KEY/);
  });

  it("rifiuta rotte con quote fuori intervallo", () => {
    expect(() =>
      loadModelConfig({ MODELS_FAKE: "1", MODEL_ROUTES: JSON.stringify({ chat_answer: { provider: "fake", model: "x", candidate: { provider: "fake", model: "y", percent: 120 } } }) }),
    ).toThrow();
  });

  it("Bedrock: Converse con schema JSON, lettura dell'output e degli embedding Titan", async () => {
    const sent: unknown[] = [];
    const client = {
      async send(cmd: ConverseCommand | InvokeModelCommand) {
        sent.push(cmd.input);
        if (cmd instanceof InvokeModelCommand) {
          return { body: new TextEncoder().encode(JSON.stringify({ embedding: [0.1, 0.2], inputTextTokenCount: 3 })) };
        }
        return {
          stopReason: "end_turn",
          output: { message: { role: "assistant", content: [{ text: '```json\n{"verdict":"supported"}\n```' }] } },
          usage: { inputTokens: 11, outputTokens: 4 },
        };
      },
    };
    const a = new BedrockAdapter({ client });
    const out = await a.generateJson(
      { provider: "bedrock", model: "eu.deepseek.v4", params: { maxTokens: 500 } },
      { system: "s", prompt: "p" },
      z.object({ verdict: z.string() }),
      "citation_judge",
    );
    expect(out).toEqual({ value: { verdict: "supported" }, usage: { inputTokens: 11, outputTokens: 4 } });
    expect(sent[0]).toMatchObject({
      modelId: "eu.deepseek.v4",
      system: [{ text: "s" }],
      inferenceConfig: { maxTokens: 500 },
      outputConfig: { textFormat: { type: "json_schema", structure: { jsonSchema: { name: "citation_judge" } } } },
    });
    const emb = await a.embed({ provider: "bedrock", model: "amazon.titan-embed-text-v2:0" }, ["a", "b"], 2);
    expect(emb).toEqual({ vectors: [[0.1, 0.2], [0.1, 0.2]], usage: { inputTokens: 6, outputTokens: 0 } });
    expect(JSON.parse(String((sent[1] as { body: string }).body))).toEqual({ inputText: "a", dimensions: 2, normalize: true });
  });

  it("legge il JSON anche dentro un blocco di codice, e rifiuta il resto", () => {
    expect(parseJsonText('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonText("ecco:\n```json\n[1]\n```")).toEqual([1]);
    expect(() => parseJsonText("niente")).toThrow(/JSON/);
  });
});
