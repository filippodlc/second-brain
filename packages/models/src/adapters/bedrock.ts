import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";
import {
  ModelResponseError,
  type EmbedResult,
  type GenerateJsonResult,
  type GenerateRequest,
  type GenerateResult,
  type GenerationTask,
  type ModelRoute,
  type ProviderAdapter,
} from "../types.ts";

const DEFAULT_MAX_TOKENS = 16_000;

/** Il minimo del client Bedrock che serve all'adattatore, sostituibile nei test. */
export interface BedrockSender {
  send(command: ConverseCommand | InvokeModelCommand): Promise<unknown>;
}

/**
 * Adattatore Amazon Bedrock: Converse API per testo e output strutturato, InvokeModel per gli embedding
 * Titan Text Embeddings v2. Un solo contratto per Claude, DeepSeek, Qwen, Mistral e i modelli open di OpenAI,
 * con i dati che restano nella regione scelta e non vanno a chi ha creato il modello.
 *
 * Il model può essere un id di modello o di inference profile (es. "eu.anthropic.claude-sonnet-5-5-v1:0").
 * L'output strutturato usa outputConfig con lo schema JSON; per i modelli che non lo supportano il testo si
 * legge comunque come JSON (anche dentro un blocco ```json) e si valida con lo schema.
 */
export class BedrockAdapter implements ProviderAdapter {
  readonly name: string;
  readonly #client: BedrockSender;

  constructor(options: { name?: string; region?: string; client?: BedrockSender } = {}) {
    this.name = options.name ?? "bedrock";
    this.#client = options.client ?? new BedrockRuntimeClient({ region: options.region });
  }

  async #converse(route: ModelRoute, req: GenerateRequest, outputConfig?: ConverseCommandInput["outputConfig"]) {
    const input: ConverseCommandInput = {
      modelId: route.model,
      system: req.system ? [{ text: req.system }] : undefined,
      messages: [{ role: "user", content: [{ text: req.prompt }] }],
      inferenceConfig: { maxTokens: req.maxTokens ?? route.params?.maxTokens ?? DEFAULT_MAX_TOKENS },
      ...(outputConfig ? { outputConfig } : {}),
    };
    const res = (await this.#client.send(new ConverseCommand(input))) as ConverseCommandOutput;
    if (res.stopReason === "max_tokens") throw new ModelResponseError(`risposta troncata dal modello ${route.model}`);
    if (res.stopReason === "guardrail_intervened" || res.stopReason === "content_filtered") {
      throw new ModelResponseError(`richiesta rifiutata dal modello ${route.model}`);
    }
    const blocks = res.output?.message?.content ?? [];
    const text = blocks.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("");
    return { text, usage: { inputTokens: res.usage?.inputTokens ?? 0, outputTokens: res.usage?.outputTokens ?? 0 } };
  }

  async generateText(route: ModelRoute, req: GenerateRequest): Promise<GenerateResult> {
    return this.#converse(route, req);
  }

  async generateJson<S extends z.ZodType>(
    route: ModelRoute,
    req: GenerateRequest,
    schema: S,
    task: GenerationTask,
  ): Promise<GenerateJsonResult<z.infer<S>>> {
    const res = await this.#converse(route, req, {
      textFormat: {
        type: "json_schema",
        structure: { jsonSchema: { name: task, schema: JSON.stringify(z.toJSONSchema(schema)) } },
      },
    });
    const parsed = schema.safeParse(parseJsonText(res.text));
    if (!parsed.success) throw new ModelResponseError(`output fuori schema dal modello ${route.model}`);
    return { value: parsed.data, usage: res.usage };
  }

  /** Titan Text Embeddings v2: un testo per richiesta, dimensioni 256, 512 o 1024. */
  async embed(route: ModelRoute, texts: readonly string[], dimensions: number): Promise<EmbedResult> {
    const vectors: number[][] = [];
    let inputTokens = 0;
    for (const text of texts) {
      const res = (await this.#client.send(
        new InvokeModelCommand({
          modelId: route.model,
          contentType: "application/json",
          accept: "application/json",
          body: JSON.stringify({ inputText: text, dimensions, normalize: true }),
        }),
      )) as { body: Uint8Array };
      const out = JSON.parse(new TextDecoder().decode(res.body)) as { embedding?: number[]; inputTextTokenCount?: number };
      if (!Array.isArray(out.embedding)) throw new ModelResponseError(`embedding mancante dal modello ${route.model}`);
      vectors.push(out.embedding);
      inputTokens += out.inputTextTokenCount ?? 0;
    }
    return { vectors, usage: { inputTokens, outputTokens: 0 } };
  }
}

/** JSON dal testo di un modello: puro, o dentro un blocco di codice. */
export function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  for (const candidate of [trimmed, fenced?.[1]?.trim()]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // prova la forma successiva
    }
  }
  throw new ModelResponseError("JSON non valido nella risposta del modello");
}
