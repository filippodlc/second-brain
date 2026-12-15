import { createHash } from "node:crypto";
import type { z } from "zod";
import type {
  DecisionRequest,
  DecisionResult,
  DecisionTask,
  EmbedResult,
  GenerateJsonResult,
  GenerateRequest,
  GenerateResult,
  GenerationTask,
  ModelRoute,
  ProviderAdapter,
} from "../types.ts";

export type FakeJsonResponder = (task: GenerationTask, req: GenerateRequest) => unknown;
/** Risposte finte per i compiti decisionali: chiave della domanda → risposta. */
export type FakeDecisionResponder = (task: DecisionTask, req: DecisionRequest) => DecisionResult["answers"];

const estimateTokens = (s: string) => Math.ceil(s.length / 4);

/**
 * Vettore deterministico da bag of words con hashing: testi con parole in comune sono vicini.
 * Serve solo per sviluppo e test, senza chiamare un fornitore.
 */
export function hashedEmbedding(text: string, dimensions: number): number[] {
  const v = new Array<number>(dimensions).fill(0);
  const words = text.toLowerCase().normalize("NFKD").match(/\p{L}[\p{L}\p{N}]*/gu) ?? [];
  for (const w of words) {
    const h = createHash("sha256").update(w).digest();
    const i = h.readUInt32BE(0) % dimensions;
    v[i]! += h[4]! & 1 ? 1 : -1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

/**
 * Fornitore finto e deterministico per sviluppo locale e test. Per l'output strutturato serve
 * un `respond` che conosca gli schemi dei compiti (vedi fakeIndexingResponder in @sb/indexing).
 */
export class FakeAdapter implements ProviderAdapter {
  readonly name: string;
  readonly calls: Array<{ task?: GenerationTask; route: ModelRoute; req: GenerateRequest }> = [];
  readonly decisions: Array<{ task: DecisionTask; route: ModelRoute; req: DecisionRequest }> = [];

  constructor(
    readonly options: {
      name?: string;
      respond?: FakeJsonResponder;
      decide?: FakeDecisionResponder;
      text?: (req: GenerateRequest) => string;
    } = {},
  ) {
    this.name = options.name ?? "fake";
  }

  async generateText(route: ModelRoute, req: GenerateRequest): Promise<GenerateResult> {
    this.calls.push({ route, req });
    const text = this.options.text ? this.options.text(req) : req.prompt.slice(0, 400);
    return { text, usage: { inputTokens: estimateTokens(req.system + req.prompt), outputTokens: estimateTokens(text) } };
  }

  async generateJson<S extends z.ZodType>(
    route: ModelRoute,
    req: GenerateRequest,
    schema: S,
    task: GenerationTask,
  ): Promise<GenerateJsonResult<z.infer<S>>> {
    this.calls.push({ task, route, req });
    if (!this.options.respond) throw new Error(`FakeAdapter: nessun respond per il compito ${task}`);
    const value = schema.parse(this.options.respond(task, req));
    return {
      value,
      usage: { inputTokens: estimateTokens(req.system + req.prompt), outputTokens: estimateTokens(JSON.stringify(value)) },
    };
  }

  async embed(_route: ModelRoute, texts: readonly string[], dimensions: number): Promise<EmbedResult> {
    return {
      vectors: texts.map((t) => hashedEmbedding(t, dimensions)),
      usage: { inputTokens: texts.reduce((n, t) => n + estimateTokens(t), 0), outputTokens: 0 },
    };
  }

  async decide(route: ModelRoute, req: DecisionRequest, task: DecisionTask): Promise<DecisionResult> {
    this.decisions.push({ task, route, req });
    if (!this.options.decide) throw new Error(`FakeAdapter: nessun decide per il compito ${task}`);
    const state = typeof req.state === "string" ? req.state : JSON.stringify(req.state);
    return { answers: this.options.decide(task, req), usage: { inputTokens: estimateTokens(state), outputTokens: 0 } };
  }
}
