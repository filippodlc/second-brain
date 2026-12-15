import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AnthropicAdapter, ModelResponseError, OpenAICompatibleAdapter } from "../src/index.ts";

/** fetch finto: registra le richieste e risponde con il JSON indicato. */
function stubFetch(respond: (body: Record<string, unknown>, url: string) => unknown) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url, body });
    return new Response(JSON.stringify(respond(body, url)), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, requests };
}

const message = (text: string, stop_reason = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-haiku-5-5",
  content: [{ type: "text", text }],
  stop_reason,
  stop_details: null,
  usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 2 },
});

describe("adattatore Anthropic", () => {
  it("chiede output strutturato con lo schema e restituisce l'oggetto validato", async () => {
    const stub = stubFetch(() => message(JSON.stringify({ summary: "ok" })));
    const adapter = new AnthropicAdapter({ client: new Anthropic({ apiKey: "test", fetch: stub.fetch, maxRetries: 0 }) });
    const out = await adapter.generateJson(
      { provider: "anthropic", model: "claude-haiku-5-5", params: { maxTokens: 500, effort: "low" } },
      { system: "sistema", prompt: "testo" },
      z.object({ summary: z.string() }),
    );
    expect(out).toEqual({ value: { summary: "ok" }, usage: { inputTokens: 12, outputTokens: 5 } });
    const req = stub.requests[0]!;
    expect(req.url).toMatch(/\/v1\/messages$/);
    expect(req.body).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 500,
      system: "sistema",
      messages: [{ role: "user", content: "testo" }],
      output_config: { effort: "low", format: { type: "json_schema" } },
    });
  });

  it("un rifiuto o una risposta troncata diventano ModelResponseError, così il gateway passa alla riserva", async () => {
    for (const stop of ["refusal", "max_tokens"]) {
      const stub = stubFetch(() => message("", stop));
      const adapter = new AnthropicAdapter({ client: new Anthropic({ apiKey: "test", fetch: stub.fetch, maxRetries: 0 }) });
      await expect(
        adapter.generateText({ provider: "anthropic", model: "claude-sonnet-5-5" }, { system: "", prompt: "x" }),
      ).rejects.toBeInstanceOf(ModelResponseError);
    }
  });
});

describe("adattatore compatibile OpenAI", () => {
  it("embedding: invia modello e dimensioni, riordina i vettori per indice", async () => {
    const stub = stubFetch(() => ({
      object: "list",
      model: "emb",
      data: [
        { object: "embedding", index: 1, embedding: [0, 1] },
        { object: "embedding", index: 0, embedding: [1, 0] },
      ],
      usage: { prompt_tokens: 4, total_tokens: 4 },
    }));
    const adapter = new OpenAICompatibleAdapter({ name: "embeddings", client: new OpenAI({ apiKey: "t", fetch: stub.fetch, maxRetries: 0 }) });
    const out = await adapter.embed({ provider: "embeddings", model: "emb" }, ["a", "b"], 2);
    expect(out.vectors).toEqual([[1, 0], [0, 1]]);
    expect(stub.requests[0]!.body).toMatchObject({ model: "emb", input: ["a", "b"], dimensions: 2 });
  });

  it("output strutturato: json_schema nella richiesta e validazione della risposta", async () => {
    const reply = (content: string) => ({
      id: "c",
      object: "chat.completion",
      created: 0,
      model: "m",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content, refusal: null } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    });
    const good = stubFetch(() => reply('{"summary":"ok"}'));
    const adapter = new OpenAICompatibleAdapter({ client: new OpenAI({ apiKey: "t", fetch: good.fetch, maxRetries: 0 }) });
    const schema = z.object({ summary: z.string() });
    const out = await adapter.generateJson({ provider: "openai-compatible", model: "m" }, { system: "s", prompt: "p" }, schema, "chunk_summary");
    expect(out.value).toEqual({ summary: "ok" });
    expect(good.requests[0]!.body).toMatchObject({ response_format: { type: "json_schema", json_schema: { name: "chunk_summary" } } });

    const bad = stubFetch(() => reply('{"altro":1}'));
    const badAdapter = new OpenAICompatibleAdapter({ client: new OpenAI({ apiKey: "t", fetch: bad.fetch, maxRetries: 0 }) });
    await expect(
      badAdapter.generateJson({ provider: "openai-compatible", model: "m" }, { system: "s", prompt: "p" }, schema, "chunk_summary"),
    ).rejects.toBeInstanceOf(ModelResponseError);
  });
});
