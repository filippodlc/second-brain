import { z } from "zod";
import { AnthropicAdapter } from "./adapters/anthropic.ts";
import { BedrockAdapter } from "./adapters/bedrock.ts";
import { DecisionsAdapter } from "./adapters/decisions.ts";
import { FakeAdapter, type FakeDecisionResponder, type FakeJsonResponder } from "./adapters/fake.ts";
import { OpenAICompatibleAdapter } from "./adapters/openai-compatible.ts";
import { DISABLED_PROVIDER, EFFORT_LEVELS, MODEL_TASKS, type ModelRoute, type ProviderAdapter, type RouteTable } from "./types.ts";

/** Listino Anthropic di novembre 2026, dollari per milione di token. */
export const KNOWN_PRICING: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
  // valutazione indipendente: input a 0,042 $ per milione di token, output gratuito
  "typesafe/jev": { inputPerMTok: 0.042, outputPerMTok: 0 },
  "typesafe/jev-1.14": { inputPerMTok: 0.042, outputPerMTok: 0 },
};

/** Endpoint predefinito dell'API decisions (AI/ML API); OpenRouter: https://openrouter.ai/api/alpha/decisions. */
export const DEFAULT_DECISIONS_URL = "https://api.aimlapi.com/v1/decisions";

const targetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  pricing: z.object({ inputPerMTok: z.number().nonnegative(), outputPerMTok: z.number().nonnegative() }).optional(),
});

const paramsSchema = z
  .object({
    maxTokens: z.number().int().positive().optional(),
    effort: z.enum(EFFORT_LEVELS).optional(),
  })
  .optional();

export const modelRouteSchema = targetSchema.extend({
  params: paramsSchema,
  fallback: targetSchema.optional(),
  /** Rilascio graduale: percentuale di utenti (0-100) servita dal candidato. */
  candidate: targetSchema.extend({ params: paramsSchema, percent: z.number().min(0).max(100) }).optional(),
  /** Esecuzione shadow: quota (0-1) delle chiamate ripetute in background dal candidato. */
  shadow: targetSchema.extend({ params: paramsSchema, rate: z.number().min(0).max(1) }).optional(),
});

/**
 * Fornitori aggiuntivi con un nome proprio (MODEL_PROVIDERS), per provare più modelli di terze parti insieme:
 * per esempio Gemini e DeepSeek su due servizi compatibili OpenAI diversi, o Bedrock in due regioni.
 * Le chiavi non stanno nel JSON: si indica il nome della variabile d'ambiente che le contiene.
 */
export const providerConfigSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("openai-compatible"), baseURL: z.url(), apiKeyEnv: z.string().optional(), sendDimensions: z.boolean().optional() }),
  z.object({ type: z.literal("anthropic"), baseURL: z.url().optional(), apiKeyEnv: z.string().optional() }),
  z.object({ type: z.literal("bedrock"), region: z.string().min(1) }),
]);
export const providersSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), providerConfigSchema);
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const routeOverridesSchema = z.partialRecord(z.enum(MODEL_TASKS), modelRouteSchema);

export function withPricing(route: ModelRoute): ModelRoute {
  const price = <T extends { model: string; pricing?: ModelRoute["pricing"] }>(t: T | undefined): T | undefined =>
    t ? { ...t, pricing: t.pricing ?? KNOWN_PRICING[t.model] } : undefined;
  return { ...route, pricing: route.pricing ?? KNOWN_PRICING[route.model], fallback: price(route.fallback), candidate: price(route.candidate), shadow: price(route.shadow) };
}

export interface ModelConfig {
  routes: RouteTable;
  embeddingDimensions: number;
  fake: boolean;
}

type Env = Record<string, string | undefined>;

function requiredInt(env: Env, key: string): number {
  const raw = env[key];
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1) {
    throw new Error(`${key} deve essere un intero positivo (dimensioni del modello di embedding scelto)`);
  }
  return n;
}

/**
 * Configurazione dei modelli dalle variabili d'ambiente.
 *
 * - MODELS_FAKE=1: tutto passa dal fornitore finto, utile in sviluppo senza chiavi.
 * - EMBEDDING_MODEL, EMBEDDING_DIMENSIONS: obbligatorie con i fornitori reali. Cambiare modello o dimensioni
 *   richiede una reindicizzazione pianificata.
 * - MODEL_ROUTES: JSON con le rotte da sostituire, per compito (vedi routeOverridesSchema).
 * - DECISIONS_API_KEY (e DECISIONS_URL, DECISIONS_MODEL): attivano il modello decisionale per smistamento
 *   delle domande e pre-filtro delle citazioni. Senza, quei compiti restano disattivati (provider "none")
 *   e il codice usa le regole di riserva.
 */
export function loadModelConfig(env: Env = process.env): ModelConfig {
  const fake = env.MODELS_FAKE === "1" || env.MODELS_FAKE === "true";
  const overrides = env.MODEL_ROUTES ? routeOverridesSchema.parse(JSON.parse(env.MODEL_ROUTES)) : {};

  let base: RouteTable;
  let embeddingDimensions: number;
  if (fake) {
    const r = (model: string): ModelRoute => ({ provider: "fake", model });
    base = Object.fromEntries(MODEL_TASKS.map((t) => [t, r(`fake-${t}`)])) as RouteTable;
    embeddingDimensions = env.EMBEDDING_DIMENSIONS ? requiredInt(env, "EMBEDDING_DIMENSIONS") : 64;
  } else {
    const haiku: ModelRoute = { provider: "anthropic", model: "claude-haiku-5-5", params: { maxTokens: 4_000 } };
    const sonnet: ModelRoute = {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      params: { maxTokens: 16_000, effort: "medium" },
      fallback: { provider: "anthropic", model: "claude-opus-5-5" },
    };
    const embeddingModel = env.EMBEDDING_MODEL;
    if (!embeddingModel && !overrides.embedding) throw new Error("EMBEDDING_MODEL non impostata");
    embeddingDimensions = requiredInt(env, "EMBEDDING_DIMENSIONS");
    const opus: ModelRoute = { provider: "anthropic", model: "claude-opus-5-5", params: { maxTokens: 8_000, effort: "low" } };
    const decision: ModelRoute = env.DECISIONS_API_KEY
      ? { provider: "decisions", model: env.DECISIONS_MODEL ?? "typesafe/jev-1.14" }
      : { provider: DISABLED_PROVIDER, model: DISABLED_PROVIDER };
    base = {
      chunk_summary: haiku,
      section_summary: haiku,
      concept_extraction: sonnet,
      folder_index: sonnet,
      chat_answer: { ...sonnet, params: { maxTokens: 8_000, effort: "low" } },
      chat_answer_fast: { ...haiku, fallback: { provider: "anthropic", model: "claude-sonnet-5-5" } },
      chat_condense: { ...haiku, params: { maxTokens: 1_000 } },
      correction_proposal: sonnet,
      folder_split: { ...haiku, params: { maxTokens: 2_000 }, fallback: { provider: "anthropic", model: "claude-sonnet-5-5" } },
      citation_judge: { ...sonnet, params: { maxTokens: 4_000, effort: "low" } },
      // secondo parere: altro modello e altro prompt
      citation_second_opinion: opus,
      // giudice della suite: fisso, diverso dai candidati per le risposte
      eval_judge: opus,
      embedding: { provider: "embeddings", model: embeddingModel ?? "" },
      query_routing: decision,
      citation_prefilter: decision,
    };
  }

  const routes = Object.fromEntries(
    MODEL_TASKS.map((t) => [t, withPricing(overrides[t] ?? base[t])]),
  ) as RouteTable;
  return { routes, embeddingDimensions, fake };
}

/**
 * Crea gli adattatori richiesti dalle rotte. Nomi riconosciuti:
 * - anthropic: ANTHROPIC_API_KEY (o le credenziali risolte dall'SDK);
 * - openai-compatible: OPENAI_COMPATIBLE_BASE_URL, OPENAI_COMPATIBLE_API_KEY;
 * - embeddings: servizio compatibile OpenAI per gli embedding, EMBEDDING_BASE_URL, EMBEDDING_API_KEY,
 *   EMBEDDING_SEND_DIMENSIONS=0 se il servizio non accetta il parametro dimensions;
 * - decisions: modello decisionale (es. Jev), DECISIONS_URL, DECISIONS_API_KEY;
 * - bedrock: Amazon Bedrock (Converse API), regione da BEDROCK_REGION o AWS_REGION, credenziali dalla catena AWS;
 * - i nomi definiti in MODEL_PROVIDERS (vedi providersSchema), che hanno la precedenza;
 * - fake: fornitore finto, con `fakeResponder` per l'output strutturato e `fakeDecider` per le decisioni.
 */
export function createAdapters(
  config: ModelConfig,
  env: Env = process.env,
  options: { fakeResponder?: FakeJsonResponder; fakeDecider?: FakeDecisionResponder } = {},
): ProviderAdapter[] {
  const names = new Set<string>();
  for (const r of Object.values(config.routes)) {
    for (const t of [r, r.fallback, r.candidate, r.shadow]) if (t) names.add(t.provider);
  }
  names.delete(DISABLED_PROVIDER);
  const providers = env.MODEL_PROVIDERS ? providersSchema.parse(JSON.parse(env.MODEL_PROVIDERS)) : {};
  // i fornitori dichiarati si registrano sempre: le rotte per organizzazione (model_route) possono usarli
  for (const name of Object.keys(providers)) names.add(name);
  return [...names].map((name): ProviderAdapter => {
    const custom = providers[name];
    if (custom) return adapterFromConfig(name, custom, env);
    switch (name) {
      case "anthropic":
        return new AnthropicAdapter({ apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL });
      case "openai-compatible":
        return new OpenAICompatibleAdapter({
          apiKey: env.OPENAI_COMPATIBLE_API_KEY,
          baseURL: env.OPENAI_COMPATIBLE_BASE_URL,
        });
      case "embeddings":
        return new OpenAICompatibleAdapter({
          name: "embeddings",
          apiKey: env.EMBEDDING_API_KEY,
          baseURL: env.EMBEDDING_BASE_URL,
          sendDimensions: env.EMBEDDING_SEND_DIMENSIONS !== "0",
        });
      case "decisions":
        return new DecisionsAdapter({ url: env.DECISIONS_URL ?? DEFAULT_DECISIONS_URL, apiKey: env.DECISIONS_API_KEY });
      case "bedrock":
        return new BedrockAdapter({ region: env.BEDROCK_REGION ?? env.AWS_REGION });
      case "fake":
        return new FakeAdapter({ respond: options.fakeResponder, decide: options.fakeDecider });
      default:
        throw new Error(`fornitore sconosciuto nelle rotte: ${name}`);
    }
  });
}

function adapterFromConfig(name: string, c: ProviderConfig, env: Env): ProviderAdapter {
  const key = (k: string | undefined) => {
    if (!k) return undefined;
    const v = env[k];
    if (!v) throw new Error(`MODEL_PROVIDERS.${name}: variabile ${k} non impostata`);
    return v;
  };
  switch (c.type) {
    case "openai-compatible":
      return new OpenAICompatibleAdapter({ name, apiKey: key(c.apiKeyEnv), baseURL: c.baseURL, sendDimensions: c.sendDimensions });
    case "anthropic":
      return new AnthropicAdapter({ name, apiKey: key(c.apiKeyEnv), baseURL: c.baseURL });
    case "bedrock":
      return new BedrockAdapter({ name, region: c.region });
  }
}
