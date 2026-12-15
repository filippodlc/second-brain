import { z } from "zod";
import { AnthropicAdapter } from "./adapters/anthropic.ts";
import { FakeAdapter, type FakeJsonResponder } from "./adapters/fake.ts";
import { OpenAICompatibleAdapter } from "./adapters/openai-compatible.ts";
import { EFFORT_LEVELS, MODEL_TASKS, type ModelRoute, type ProviderAdapter, type RouteTable } from "./types.ts";

/** Listino Anthropic di novembre 2026, dollari per milione di token. */
export const KNOWN_PRICING: Record<string, { inputPerMTok: number; outputPerMTok: number }> = {
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20 },
};

const targetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  pricing: z.object({ inputPerMTok: z.number().nonnegative(), outputPerMTok: z.number().nonnegative() }).optional(),
});

export const modelRouteSchema = targetSchema.extend({
  params: z
    .object({
      maxTokens: z.number().int().positive().optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
    })
    .optional(),
  fallback: targetSchema.optional(),
});

export const routeOverridesSchema = z.partialRecord(z.enum(MODEL_TASKS), modelRouteSchema);

function withPricing(route: ModelRoute): ModelRoute {
  const pricing = route.pricing ?? KNOWN_PRICING[route.model];
  const fallback = route.fallback
    ? { ...route.fallback, pricing: route.fallback.pricing ?? KNOWN_PRICING[route.fallback.model] }
    : undefined;
  return { ...route, pricing, fallback };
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
    base = {
      chunk_summary: haiku,
      section_summary: haiku,
      concept_extraction: sonnet,
      folder_index: sonnet,
      chat_answer: sonnet,
      citation_judge: sonnet,
      embedding: { provider: "embeddings", model: embeddingModel ?? "" },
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
 * - fake: fornitore finto, con `fakeResponder` per l'output strutturato.
 */
export function createAdapters(
  config: ModelConfig,
  env: Env = process.env,
  options: { fakeResponder?: FakeJsonResponder } = {},
): ProviderAdapter[] {
  const names = new Set<string>();
  for (const r of Object.values(config.routes)) {
    names.add(r.provider);
    if (r.fallback) names.add(r.fallback.provider);
  }
  return [...names].map((name): ProviderAdapter => {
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
      case "fake":
        return new FakeAdapter({ respond: options.fakeResponder });
      default:
        throw new Error(`fornitore sconosciuto nelle rotte: ${name}`);
    }
  });
}
