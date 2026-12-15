import OpenAI from "openai";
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

/**
 * Adattatore per le API compatibili OpenAI: OpenAI, Grok, DeepSeek, OpenRouter, Voyage, vLLM e la maggior
 * parte dei servizi per modelli open. Il nome permette di registrare più istanze con base URL diversi.
 */
export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly name: string;
  readonly #client: OpenAI;
  /** Alcuni servizi non accettano il parametro dimensions: in quel caso il modello deve già produrle. */
  readonly #sendDimensions: boolean;

  constructor(options: {
    name?: string;
    apiKey?: string;
    baseURL?: string;
    sendDimensions?: boolean;
    client?: OpenAI;
  }) {
    this.name = options.name ?? "openai-compatible";
    this.#client = options.client ?? new OpenAI({ apiKey: options.apiKey, baseURL: options.baseURL });
    this.#sendDimensions = options.sendDimensions ?? true;
  }

  async #complete(route: ModelRoute, req: GenerateRequest, responseFormat?: OpenAI.ResponseFormatJSONSchema) {
    const res = await this.#client.chat.completions.create({
      model: route.model,
      max_completion_tokens: req.maxTokens ?? route.params?.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.prompt },
      ],
      ...(responseFormat ? { response_format: responseFormat } : {}),
    });
    const choice = res.choices[0];
    if (!choice) throw new ModelResponseError(`nessuna risposta dal modello ${route.model}`);
    if (choice.finish_reason === "length") throw new ModelResponseError(`risposta troncata dal modello ${route.model}`);
    if (choice.message.refusal) throw new ModelResponseError(`richiesta rifiutata dal modello ${route.model}`);
    return {
      text: choice.message.content ?? "",
      usage: { inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: res.usage?.completion_tokens ?? 0 },
    };
  }

  async generateText(route: ModelRoute, req: GenerateRequest): Promise<GenerateResult> {
    return this.#complete(route, req);
  }

  async generateJson<S extends z.ZodType>(
    route: ModelRoute,
    req: GenerateRequest,
    schema: S,
    task: GenerationTask,
  ): Promise<GenerateJsonResult<z.infer<S>>> {
    const res = await this.#complete(route, req, {
      type: "json_schema",
      json_schema: { name: task, schema: z.toJSONSchema(schema) as Record<string, unknown> },
    });
    let json: unknown;
    try {
      json = JSON.parse(res.text);
    } catch {
      throw new ModelResponseError(`JSON non valido dal modello ${route.model}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ModelResponseError(`output fuori schema dal modello ${route.model}`);
    return { value: parsed.data, usage: res.usage };
  }

  async embed(route: ModelRoute, texts: readonly string[], dimensions: number): Promise<EmbedResult> {
    const res = await this.#client.embeddings.create({
      model: route.model,
      input: [...texts],
      ...(this.#sendDimensions ? { dimensions } : {}),
    });
    const vectors = [...res.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    return { vectors, usage: { inputTokens: res.usage?.prompt_tokens ?? 0, outputTokens: 0 } };
  }
}
