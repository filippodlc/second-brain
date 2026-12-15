import type { z } from "zod";
import { Semaphore } from "./limiter.ts";
import {
  DISABLED_PROVIDER,
  ModelResponseError,
  type CallContext,
  type DecisionRequest,
  type DecisionResult,
  type DecisionTask,
  type EmbedResult,
  type GenerateRequest,
  type GenerationTask,
  type ModelRoute,
  type ModelTarget,
  type ModelTask,
  type ProviderAdapter,
  type RouteTable,
  type Usage,
  type UsageRecorder,
} from "./types.ts";

export interface ModelGatewayOptions {
  adapters: readonly ProviderAdapter[];
  /** Rotte predefinite, di solito da configurazione (vedi loadModelConfig). */
  routes: RouteTable;
  /** Dimensioni degli embedding: ogni vettore restituito deve averle, altrimenti la chiamata fallisce. */
  embeddingDimensions: number;
  /** Rotte personalizzate per organizzazione (tabella model_route). */
  orgRoutes?: (orgId: string) => Promise<Partial<RouteTable>>;
  recorder?: UsageRecorder;
  /** Massimo di richieste contemporanee ai modelli per organizzazione, in questo processo. */
  maxConcurrentPerOrg?: number;
  /** Testi per richiesta di embedding. */
  embeddingBatchSize?: number;
  now?: () => number;
}

export function costUsd(target: ModelTarget, usage: Usage): number {
  if (!target.pricing) return 0;
  return (usage.inputTokens * target.pricing.inputPerMTok + usage.outputTokens * target.pricing.outputPerMTok) / 1e6;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000);

/**
 * Interfaccia unica verso i modelli. Risolve la rotta del compito (con eventuale personalizzazione
 * dell'organizzazione), limita la concorrenza per tenant, passa al modello di riserva in caso di errore
 * e registra token e costo di ogni tentativo.
 */
export class ModelGateway {
  readonly #adapters: Map<string, ProviderAdapter>;
  readonly #limiters = new Map<string, Semaphore>();
  readonly #now: () => number;

  constructor(readonly options: ModelGatewayOptions) {
    this.#adapters = new Map(options.adapters.map((a) => [a.name, a]));
    this.#now = options.now ?? Date.now;
    if (!Number.isInteger(options.embeddingDimensions) || options.embeddingDimensions < 1) {
      throw new Error(`dimensioni degli embedding non valide: ${options.embeddingDimensions}`);
    }
    for (const [task, route] of Object.entries(options.routes)) {
      if (route.provider !== DISABLED_PROVIDER) this.#adapterFor(route, task as ModelTask);
    }
  }

  get embeddingDimensions(): number {
    return this.options.embeddingDimensions;
  }

  async route(orgId: string, task: ModelTask): Promise<ModelRoute> {
    const custom = this.options.orgRoutes ? (await this.options.orgRoutes(orgId))[task] : undefined;
    return custom ?? this.options.routes[task];
  }

  /** Identificativo stabile del modello usato per un compito, per le chiavi di idempotenza. */
  async modelKey(orgId: string, task: ModelTask): Promise<string> {
    const r = await this.route(orgId, task);
    return `${r.provider}:${r.model}`;
  }

  /** true se il compito ha un modello configurato (provider diverso da "none"). */
  async enabled(orgId: string, task: ModelTask): Promise<boolean> {
    return (await this.route(orgId, task)).provider !== DISABLED_PROVIDER;
  }

  /**
   * Domande chiuse a un modello decisionale. Controlla che ogni risposta sia presente, del tipo chiesto e con
   * probabilità valide; un compito disattivato fallisce: il chiamante deve verificare prima con enabled().
   */
  async decide(ctx: CallContext, task: DecisionTask, req: DecisionRequest): Promise<DecisionResult["answers"]> {
    return this.#withFallback(ctx, task, async (route, adapter) => {
      if (!adapter.decide) throw new Error(`il fornitore ${adapter.name} non è un modello decisionale`);
      const res = await adapter.decide(route, req, task);
      for (const [key, q] of Object.entries(req.questions)) {
        const a = res.answers[key];
        const ok =
          a?.type === q.type &&
          (a.type === "noul"
            ? a.yes >= 0 && a.yes <= 1
            : q.type === "choice" && a.choice in q.criteria && Object.values(a.probabilities).every((p) => p >= 0 && p <= 1));
        if (!ok) throw new ModelResponseError(`risposta decisionale non valida per ${key}`);
      }
      return { value: res.answers, usage: res.usage };
    });
  }

  async generateText(ctx: CallContext, task: GenerationTask, req: GenerateRequest): Promise<string> {
    return this.#withFallback(ctx, task, async (route, adapter) => {
      if (!adapter.generateText) throw new Error(`il fornitore ${adapter.name} non genera testo`);
      const res = await adapter.generateText(route, req);
      return { value: res.text, usage: res.usage };
    });
  }

  async generateJson<S extends z.ZodType>(
    ctx: CallContext,
    task: GenerationTask,
    req: GenerateRequest,
    schema: S,
  ): Promise<z.infer<S>> {
    return this.#withFallback(ctx, task, async (route, adapter) => {
      if (!adapter.generateJson) throw new Error(`il fornitore ${adapter.name} non supporta l'output strutturato`);
      const res = await adapter.generateJson(route, req, schema, task);
      // validazione anche qui: un adattatore non deve poter restituire dati fuori schema
      return { value: schema.parse(res.value), usage: res.usage };
    });
  }

  /** Embedding dei testi, a lotti. Ogni vettore deve avere le dimensioni configurate. */
  async embed(ctx: CallContext, texts: readonly string[]): Promise<{ vectors: number[][]; model: string }> {
    const dims = this.options.embeddingDimensions;
    const batch = this.options.embeddingBatchSize ?? 64;
    const vectors: number[][] = [];
    let model = "";
    for (let i = 0; i < texts.length; i += batch) {
      const slice = texts.slice(i, i + batch);
      const res = await this.#withFallback(ctx, "embedding", async (route, adapter) => {
        if (!adapter.embed) throw new Error(`il fornitore ${adapter.name} non calcola embedding`);
        const out: EmbedResult = await adapter.embed(route, slice, dims);
        if (out.vectors.length !== slice.length) {
          throw new Error(`embedding: attesi ${slice.length} vettori, ricevuti ${out.vectors.length}`);
        }
        const bad = out.vectors.find((v) => v.length !== dims);
        if (bad) throw new Error(`embedding: attese ${dims} dimensioni, ricevute ${bad.length}`);
        return { value: { vectors: out.vectors, model: `${route.provider}:${route.model}` }, usage: out.usage };
      });
      vectors.push(...res.vectors);
      model = res.model;
    }
    return { vectors, model };
  }

  #adapterFor(target: ModelTarget, task: ModelTask): ProviderAdapter {
    if (target.provider === DISABLED_PROVIDER) throw new Error(`compito ${task}: disattivato nelle rotte`);
    const adapter = this.#adapters.get(target.provider);
    if (!adapter) throw new Error(`compito ${task}: fornitore non registrato "${target.provider}"`);
    return adapter;
  }

  #limiter(orgId: string): Semaphore {
    let s = this.#limiters.get(orgId);
    if (!s) {
      s = new Semaphore(this.options.maxConcurrentPerOrg ?? 8);
      this.#limiters.set(orgId, s);
    }
    return s;
  }

  async #withFallback<T>(
    ctx: CallContext,
    task: ModelTask,
    call: (route: ModelRoute, adapter: ProviderAdapter) => Promise<{ value: T; usage: Usage }>,
  ): Promise<T> {
    const route = await this.route(ctx.orgId, task);
    const attempts: ModelRoute[] = [route];
    if (route.fallback) attempts.push({ ...route, ...route.fallback, fallback: undefined });

    let lastError: unknown;
    for (const attempt of attempts) {
      const started = this.#now();
      try {
        const adapter = this.#adapterFor(attempt, task);
        const res = await this.#limiter(ctx.orgId).run(() => call(attempt, adapter));
        await this.#record(ctx, task, attempt, res.usage, started, true);
        return res.value;
      } catch (e) {
        lastError = e;
        await this.#record(ctx, task, attempt, { inputTokens: 0, outputTokens: 0 }, started, false, errorMessage(e));
      }
    }
    throw lastError;
  }

  async #record(
    ctx: CallContext,
    task: ModelTask,
    target: ModelTarget,
    usage: Usage,
    started: number,
    ok: boolean,
    error?: string,
  ) {
    if (!this.options.recorder) return;
    try {
      await this.options.recorder({
        orgId: ctx.orgId,
        subject: ctx.subject,
        task,
        provider: target.provider,
        model: target.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: costUsd(target, usage),
        durationMs: this.#now() - started,
        ok,
        error,
      });
    } catch (e) {
      // il tracciamento non deve far fallire il lavoro
      console.error("registrazione della chiamata al modello fallita", e);
    }
  }
}
