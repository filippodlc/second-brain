import type { z } from "zod";

/**
 * Compiti, non modelli: il codice chiede un compito e la tabella delle rotte decide
 * fornitore, modello e parametri. Cambiare modello è un cambio di configurazione.
 */
export const MODEL_TASKS = [
  /** Map: riassunto di un singolo chunk, con un modello veloce. */
  "chunk_summary",
  /** Reduce intermedio: riassunto di un gruppo di sezioni quando il documento è lungo. */
  "section_summary",
  /** Reduce per documento: riassunto finale e concept OKF. */
  "concept_extraction",
  /** Reduce per cartella: index.md di una cartella o dello space. */
  "folder_index",
  /** Fasi successive. */
  "chat_answer",
  "citation_judge",
  "embedding",
] as const;
export type ModelTask = (typeof MODEL_TASKS)[number];
export type GenerationTask = Exclude<ModelTask, "embedding">;

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelTarget {
  /** Nome dell'adattatore registrato: anthropic, openai-compatible, fake, ... */
  provider: string;
  model: string;
  /** Prezzi in dollari per milione di token, per il tracciamento dei costi. */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}

export interface ModelRoute extends ModelTarget {
  params?: {
    maxTokens?: number;
    effort?: Effort;
  };
  /** Modello di riserva se il principale fallisce o rifiuta la richiesta. */
  fallback?: ModelTarget;
}

export type RouteTable = Record<ModelTask, ModelRoute>;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface GenerateRequest {
  system: string;
  prompt: string;
  maxTokens?: number;
}

export interface GenerateResult {
  text: string;
  usage: Usage;
}

export interface GenerateJsonResult<T> {
  value: T;
  usage: Usage;
}

export interface EmbedResult {
  vectors: number[][];
  usage: Usage;
}

/** Errore che il gateway può aggirare passando al modello di riserva (rifiuto, risposta non valida). */
export class ModelResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelResponseError";
  }
}

/**
 * Adattatore verso un fornitore. Implementa solo ciò che il fornitore offre:
 * Anthropic non ha embedding, un servizio di soli embedding non genera testo.
 */
export interface ProviderAdapter {
  readonly name: string;
  generateText?(route: ModelRoute, req: GenerateRequest): Promise<GenerateResult>;
  generateJson?<S extends z.ZodType>(
    route: ModelRoute,
    req: GenerateRequest,
    schema: S,
    task: GenerationTask,
  ): Promise<GenerateJsonResult<z.infer<S>>>;
  embed?(route: ModelRoute, texts: readonly string[], dimensions: number): Promise<EmbedResult>;
}

/** Riga di tracciamento: ogni chiamata registra compito, fornitore, modello, token e costo. */
export interface ModelCallRecord {
  orgId: string;
  task: ModelTask;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  /** Riferimento libero al lavoro che ha generato la chiamata (es. document:<id>). */
  subject?: string;
}

export type UsageRecorder = (record: ModelCallRecord) => Promise<void>;

export interface CallContext {
  orgId: string;
  subject?: string;
}
