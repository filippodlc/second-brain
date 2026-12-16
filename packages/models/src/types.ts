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
  /** Risposta in chat con un modello capace di sintesi. */
  "chat_answer",
  /** Risposta in chat a una domanda semplice, con un modello economico. */
  "chat_answer_fast",
  /** Chat: riscrive l'ultima domanda di una conversazione come domanda autonoma, per la ricerca. */
  "chat_condense",
  /** Correzioni dalla chat: nuova versione proposta di un concept a partire dalla segnalazione dell'utente. */
  "correction_proposal",
  /** Divisione automatica di una cartella grande: nome di ogni gruppo di documenti simili. */
  "folder_split",
  /** Fact checking: giudice LLM di una coppia affermazione-passaggio. */
  "citation_judge",
  /** Fact checking: secondo parere indipendente (altro modello e altro prompt). */
  "citation_second_opinion",
  /** Giudice fisso della suite di valutazione, diverso dai modelli candidati. */
  "eval_judge",
  "embedding",
  /** Modello decisionale: smistamento delle domande tra modello economico e modello capace. */
  "query_routing",
  /** Modello decisionale: pre-filtro delle citazioni prima del giudice LLM. */
  "citation_prefilter",
] as const;
export type ModelTask = (typeof MODEL_TASKS)[number];
/** Compiti a risposta chiusa, serviti da un modello decisionale (es. Jev) che restituisce probabilità calibrate. */
export const DECISION_TASKS = ["query_routing", "citation_prefilter"] as const satisfies readonly ModelTask[];
export type DecisionTask = (typeof DECISION_TASKS)[number];
export type GenerationTask = Exclude<ModelTask, "embedding" | DecisionTask>;

/**
 * Fornitore riservato: il compito è disattivato e il codice usa le sue regole di riserva
 * (per esempio nessun pre-filtro: ogni citazione va al giudice LLM).
 */
export const DISABLED_PROVIDER = "none";

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ModelTarget {
  /** Nome dell'adattatore registrato: anthropic, openai-compatible, fake, ... */
  provider: string;
  model: string;
  /** Prezzi in dollari per milione di token, per il tracciamento dei costi. */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}

export interface ModelParams {
  maxTokens?: number;
  effort?: Effort;
}

export interface ModelRoute extends ModelTarget {
  params?: ModelParams;
  /** Modello di riserva se il principale fallisce o rifiuta la richiesta. */
  fallback?: ModelTarget;
  /**
   * Rilascio graduale di un modello candidato: risponde al posto del principale per `percent` utenti su 100
   * (assegnazione stabile per utente, o per soggetto della chiamata se l'utente manca). Se il candidato
   * fallisce, risponde il principale. Tornare indietro è un cambio di configurazione.
   */
  candidate?: ModelTarget & { params?: ModelParams; percent: number };
  /**
   * Esecuzione shadow: per una quota `rate` (0-1) delle chiamate riuscite il candidato elabora la stessa
   * richiesta in background. La sua risposta non arriva mai all'utente: si salva accanto a quella del
   * principale per il confronto.
   */
  shadow?: ModelTarget & { params?: ModelParams; rate: number };
}

/** Ruolo del modello in una chiamata: principale, riserva, candidato del rilascio graduale, shadow. */
export const CALL_VARIANTS = ["primary", "fallback", "candidate", "shadow"] as const;
export type CallVariant = (typeof CALL_VARIANTS)[number];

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

/**
 * Domanda chiusa per un modello decisionale.
 * - noul: sì o no, con la probabilità del sì;
 * - choice: una tra più opzioni (chiave → descrizione), con una probabilità per opzione.
 */
export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true: string; false: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string | null> };

export interface DecisionRequest {
  /** Contesto da valutare: testo o oggetto JSON. */
  state: string | Record<string, unknown>;
  questions: Record<string, DecisionQuestion>;
}

export type DecisionAnswer =
  | { type: "noul"; yes: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> };

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>;
  usage: Usage;
  /** Versione del modello che ha risposto, se il fornitore la restituisce. */
  model?: string;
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
  decide?(route: ModelRoute, req: DecisionRequest, task: DecisionTask): Promise<DecisionResult>;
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
  variant?: CallVariant;
}

export type UsageRecorder = (record: ModelCallRecord) => Promise<void>;

/** Esito di una chiamata riuscita, per chi deve sapere quale modello ha risposto davvero. */
export interface CallInfo {
  task: ModelTask;
  provider: string;
  model: string;
  variant: CallVariant;
}

export interface CallContext {
  orgId: string;
  subject?: string;
  /** Utente per cui si lavora: rende stabile l'assegnazione al candidato del rilascio graduale. */
  actor?: string;
  /** Chiamata quando un modello risponde (dopo eventuali riserve). */
  onCall?: (info: CallInfo) => void;
}

/**
 * Coppia principale-candidato dell'esecuzione shadow. La richiesta è quella data al principale, quindi
 * contiene solo testo che l'utente può leggere; si conserva nell'organizzazione, con la stessa sicurezza.
 */
export interface ShadowSample {
  orgId: string;
  task: ModelTask;
  subject?: string;
  kind: "text" | "json" | "decision";
  request: Record<string, unknown>;
  primary: { provider: string; model: string; output: unknown; durationMs: number; costUsd: number };
  candidate: { provider: string; model: string; output: unknown; error?: string; durationMs: number; costUsd: number };
}

export type ShadowRecorder = (sample: ShadowSample) => Promise<void>;
