import { createHash } from "node:crypto";
import type { z } from "zod";
import { Semaphore } from "./limiter.ts";
import {
  DISABLED_PROVIDER,
  ModelResponseError,
  type CallContext,
  type CallVariant,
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
  type ShadowRecorder,
  type ShadowSample,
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
  /** Coppie principale-candidato dell'esecuzione shadow (tabella model_shadow_sample). */
  shadowRecorder?: ShadowRecorder;
  /**
   * Chiamate shadow contemporanee per organizzazione, in questo processo. Oltre il limite il campione si
   * salta: lo shadow non deve mai rallentare il lavoro vero né accumulare code.
   */
  maxShadowConcurrentPerOrg?: number;
  /** Numero casuale in [0, 1), sostituibile nei test. */
  random?: () => number;
}

export function costUsd(target: ModelTarget, usage: Usage): number {
  if (!target.pricing) return 0;
  return (usage.inputTokens * target.pricing.inputPerMTok + usage.outputTokens * target.pricing.outputPerMTok) / 1e6;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000);

/** Posizione stabile 0-99 di una chiave: lo stesso utente resta sempre dalla stessa parte del rilascio. */
export function rolloutBucket(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) % 100;
}

type Attempt = { route: ModelRoute; variant: CallVariant };

/** Cosa sa il gateway della richiesta, per i campioni shadow. */
interface CallShape {
  kind: ShadowSample["kind"];
  request: Record<string, unknown>;
}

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
      for (const t of [route, route.fallback, route.candidate, route.shadow]) {
        if (t && t.provider !== DISABLED_PROVIDER) this.#adapterFor(t, task as ModelTask);
      }
    }
  }

  /** Il fornitore è registrato in questo processo (per validare le rotte prima di salvarle). */
  hasProvider(name: string): boolean {
    return name === DISABLED_PROVIDER || this.#adapters.has(name);
  }

  get embeddingDimensions(): number {
    return this.options.embeddingDimensions;
  }

  async route(orgId: string, task: ModelTask): Promise<ModelRoute> {
    const custom = this.options.orgRoutes ? (await this.options.orgRoutes(orgId))[task] : undefined;
    return custom ?? this.options.routes[task];
  }

  /** Identificativo stabile del modello usato per un compito, per le chiavi di idempotenza. */
  async modelKey(orgId: string, task: ModelTask, ctx?: CallContext): Promise<string> {
    const r = await this.route(orgId, task);
    // con un rilascio graduale la chiave è quella del modello che risponderà a questa chiamata
    const first = ctx ? this.#attempts(r, task, ctx)[0]!.route : r;
    return `${first.provider}:${first.model}`;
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
    }, { kind: "decision", request: { state: req.state, questions: req.questions } });
  }

  async generateText(ctx: CallContext, task: GenerationTask, req: GenerateRequest): Promise<string> {
    return this.#withFallback(ctx, task, async (route, adapter) => {
      if (!adapter.generateText) throw new Error(`il fornitore ${adapter.name} non genera testo`);
      const res = await adapter.generateText(route, req);
      return { value: res.text, usage: res.usage };
    }, { kind: "text", request: { system: req.system, prompt: req.prompt } });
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
    }, { kind: "json", request: { system: req.system, prompt: req.prompt } });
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

  /**
   * Tentativi per un compito: il candidato del rilascio graduale (se l'utente cade nella sua quota), poi il
   * principale, poi la riserva del principale.
   */
  #attempts(route: ModelRoute, task: ModelTask, ctx: CallContext): Attempt[] {
    const attempts: Attempt[] = [];
    const c = route.candidate;
    if (c && c.percent > 0) {
      const key = ctx.actor ?? ctx.subject;
      const inRollout = c.percent >= 100 || (key ? rolloutBucket(`${task}:${key}`) : Math.floor(this.#random() * 100)) < c.percent;
      if (inRollout) {
        attempts.push({
          route: { provider: c.provider, model: c.model, pricing: c.pricing, params: c.params ?? route.params },
          variant: "candidate",
        });
      }
    }
    const base: ModelRoute = { ...route, candidate: undefined, shadow: undefined, fallback: undefined };
    attempts.push({ route: base, variant: "primary" });
    if (route.fallback) attempts.push({ route: { ...base, ...route.fallback }, variant: "fallback" });
    return attempts;
  }

  get #random(): () => number {
    return this.options.random ?? Math.random;
  }

  async #withFallback<T>(
    ctx: CallContext,
    task: ModelTask,
    call: (route: ModelRoute, adapter: ProviderAdapter) => Promise<{ value: T; usage: Usage }>,
    shape?: CallShape,
  ): Promise<T> {
    const route = await this.route(ctx.orgId, task);
    let lastError: unknown;
    for (const attempt of this.#attempts(route, task, ctx)) {
      const started = this.#now();
      try {
        const adapter = this.#adapterFor(attempt.route, task);
        const res = await this.#limiter(ctx.orgId).run(() => call(attempt.route, adapter));
        const durationMs = this.#now() - started;
        const cost = costUsd(attempt.route, res.usage);
        await this.#record(ctx, task, attempt.route, res.usage, started, true, undefined, attempt.variant);
        ctx.onCall?.({ task, provider: attempt.route.provider, model: attempt.route.model, variant: attempt.variant });
        if (shape && route.shadow && attempt.variant !== "candidate") {
          this.#maybeShadow(ctx, task, route, call, shape, {
            provider: attempt.route.provider,
            model: attempt.route.model,
            output: res.value,
            durationMs,
            costUsd: cost,
          });
        }
        return res.value;
      } catch (e) {
        lastError = e;
        await this.#record(ctx, task, attempt.route, { inputTokens: 0, outputTokens: 0 }, started, false, errorMessage(e), attempt.variant);
      }
    }
    throw lastError;
  }

  readonly #shadowActive = new Map<string, number>();
  readonly #shadowPending = new Set<Promise<void>>();

  /** Attende le chiamate shadow in corso (test, chiusura ordinata del processo). */
  async drainShadows(): Promise<void> {
    while (this.#shadowPending.size) await Promise.allSettled([...this.#shadowPending]);
  }

  #maybeShadow<T>(
    ctx: CallContext,
    task: ModelTask,
    route: ModelRoute,
    call: (route: ModelRoute, adapter: ProviderAdapter) => Promise<{ value: T; usage: Usage }>,
    shape: CallShape,
    primary: ShadowSample["primary"],
  ): void {
    const s = route.shadow!;
    if (!(s.rate > 0) || this.#random() >= s.rate) return;
    const limit = this.options.maxShadowConcurrentPerOrg ?? 2;
    const active = this.#shadowActive.get(ctx.orgId) ?? 0;
    if (active >= limit) return;
    this.#shadowActive.set(ctx.orgId, active + 1);
    const target: ModelRoute = { provider: s.provider, model: s.model, pricing: s.pricing, params: s.params ?? route.params };
    const run = async () => {
      const started = this.#now();
      let output: unknown = null;
      let error: string | undefined;
      let usage: Usage = { inputTokens: 0, outputTokens: 0 };
      try {
        const adapter = this.#adapterFor(target, task);
        const res = await call(target, adapter);
        output = res.value;
        usage = res.usage;
      } catch (e) {
        error = errorMessage(e);
      }
      const durationMs = this.#now() - started;
      await this.#record(ctx, task, target, usage, started, !error, error, "shadow");
      if (this.options.shadowRecorder) {
        await this.options.shadowRecorder({
          orgId: ctx.orgId,
          task,
          subject: ctx.subject,
          kind: shape.kind,
          request: shape.request,
          primary,
          candidate: { provider: target.provider, model: target.model, output, error, durationMs, costUsd: costUsd(target, usage) },
        });
      }
    };
    const p = run()
      .catch((e) => console.error("esecuzione shadow fallita", e))
      .finally(() => {
        this.#shadowActive.set(ctx.orgId, (this.#shadowActive.get(ctx.orgId) ?? 1) - 1);
        this.#shadowPending.delete(p);
      });
    this.#shadowPending.add(p);
  }

  async #record(
    ctx: CallContext,
    task: ModelTask,
    target: ModelTarget,
    usage: Usage,
    started: number,
    ok: boolean,
    error?: string,
    variant: CallVariant = "primary",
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
        variant,
      });
    } catch (e) {
      // il tracciamento non deve far fallire il lavoro
      console.error("registrazione della chiamata al modello fallita", e);
    }
  }
}
