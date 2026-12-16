import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import {
  ModelResponseError,
  type GenerateJsonResult,
  type GenerateRequest,
  type GenerateResult,
  type ModelRoute,
  type ProviderAdapter,
} from "../types.ts";

const DEFAULT_MAX_TOKENS = 16_000;

/**
 * Adattatore Anthropic (Messages API). Non offre embedding: quel compito va instradato
 * verso un altro fornitore.
 */
export class AnthropicAdapter implements ProviderAdapter {
  readonly name: string;
  readonly #client: Anthropic;

  constructor(options: { name?: string; apiKey?: string; baseURL?: string; client?: Anthropic } = {}) {
    this.name = options.name ?? "anthropic";
    this.#client = options.client ?? new Anthropic({ apiKey: options.apiKey, baseURL: options.baseURL });
  }

  #params(route: ModelRoute, req: GenerateRequest) {
    return {
      model: route.model,
      max_tokens: req.maxTokens ?? route.params?.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: req.system,
      messages: [{ role: "user" as const, content: req.prompt }],
    };
  }

  #check(message: Anthropic.Message) {
    if (message.stop_reason === "refusal") {
      throw new ModelResponseError(`richiesta rifiutata dal modello ${message.model}`);
    }
    if (message.stop_reason === "max_tokens") {
      throw new ModelResponseError(`risposta troncata (max_tokens) dal modello ${message.model}`);
    }
  }

  #usage(message: Anthropic.Message) {
    const u = message.usage;
    return {
      inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      outputTokens: u.output_tokens,
    };
  }

  async generateText(route: ModelRoute, req: GenerateRequest): Promise<GenerateResult> {
    const message = await this.#client.messages.create({
      ...this.#params(route, req),
      ...(route.params?.effort ? { output_config: { effort: route.params.effort } } : {}),
    });
    this.#check(message);
    const text = message.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    return { text, usage: this.#usage(message) };
  }

  async generateJson<S extends z.ZodType>(
    route: ModelRoute,
    req: GenerateRequest,
    schema: S,
  ): Promise<GenerateJsonResult<z.infer<S>>> {
    const message = await this.#client.messages.parse({
      ...this.#params(route, req),
      output_config: {
        format: zodOutputFormat(schema),
        ...(route.params?.effort ? { effort: route.params.effort } : {}),
      },
    });
    this.#check(message);
    if (message.parsed_output == null) {
      throw new ModelResponseError(`output strutturato non valido dal modello ${message.model}`);
    }
    return { value: message.parsed_output as z.infer<S>, usage: this.#usage(message) };
  }
}
