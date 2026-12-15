import { z } from "zod";
import {
  ModelResponseError,
  type DecisionAnswer,
  type DecisionRequest,
  type DecisionResult,
  type ModelRoute,
  type ProviderAdapter,
} from "../types.ts";

const answerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }),
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    confidence: z.number().min(0).max(1),
    probabilities: z.record(z.string(), z.number().min(0).max(1)),
  }),
]);

const responseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), answerSchema),
  usage: z.object({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative().optional() }).optional(),
});

export interface DecisionsAdapterOptions {
  name?: string;
  /** URL completo dell'endpoint, es. https://api.aimlapi.com/v1/decisions o https://openrouter.ai/api/alpha/decisions. */
  url: string;
  apiKey?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Adattatore per i modelli decisionali come Jev (TypeSafe AI), con l'API "decisions": il modello non genera
 * testo, riceve uno stato e domande chiuse e restituisce probabilità calibrate. Lo stesso formato è servito
 * da più intermediari (AI/ML API, OpenRouter, Vercel AI Gateway): cambia solo l'URL.
 */
export class DecisionsAdapter implements ProviderAdapter {
  readonly name: string;
  readonly #fetch: typeof fetch;

  constructor(readonly options: DecisionsAdapterOptions) {
    this.name = options.name ?? "decisions";
    this.#fetch = options.fetch ?? fetch;
  }

  async decide(route: ModelRoute, req: DecisionRequest): Promise<DecisionResult> {
    const res = await this.#fetch(this.options.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: route.model, state: req.state, questions: req.questions }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 500);
      throw new Error(`modello decisionale ${route.model}: HTTP ${res.status} ${detail}`);
    }
    const parsed = responseSchema.safeParse(await res.json());
    if (!parsed.success) throw new ModelResponseError(`risposta non valida dal modello decisionale ${route.model}`);

    const answers: Record<string, DecisionAnswer> = {};
    for (const [key, q] of Object.entries(req.questions)) {
      const a = parsed.data.answers[key];
      if (!a || a.type !== q.type) throw new ModelResponseError(`modello decisionale ${route.model}: manca la risposta a ${key}`);
      answers[key] = a.type === "noul" ? { type: "noul", yes: a.noul } : a;
    }
    return {
      answers,
      model: parsed.data.model,
      usage: { inputTokens: parsed.data.usage?.input_tokens ?? 0, outputTokens: parsed.data.usage?.output_tokens ?? 0 },
    };
  }
}
