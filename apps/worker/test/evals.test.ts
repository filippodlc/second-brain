import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { fakeAnsweringResponder, fakeDecider } from "@sb/answering";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import { compareRuns, gatesSchema } from "../src/evals/compare.ts";
import { runEvalSuite } from "../src/evals/run.ts";
import { loadSuite } from "../src/evals/suite.ts";
import { appDb, TEST_EMBEDDING_DIMENSIONS } from "../../../packages/db/test/helpers.ts";

const { db, pool } = appDb();
afterAll(() => pool.end());

const SUITE = fileURLToPath(new URL("../../../evals/suite.json", import.meta.url));
const GATES = fileURLToPath(new URL("../../../evals/gates.json", import.meta.url));

describe("suite di valutazione", () => {
  it("gira end-to-end con il fornitore finto: corpus indicizzato, tutti i set misurati, nessun contenuto trapelato", async () => {
    const gateway = new ModelGateway({
      adapters: [new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider })],
      routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
      embeddingDimensions: TEST_EMBEDDING_DIMENSIONS,
    });
    const run = await runEvalSuite(db, gateway, await loadSuite(SUITE), { label: "test" });
    expect(Object.keys(run.metrics).sort()).toEqual(["answers", "citations", "costs", "format", "permissions", "retrieval", "routing", "summaries", "unanswerable"]);
    expect(run.metrics.permissions).toMatchObject({ leaks: 0, allowedReachRate: 1 });
    expect(run.metrics.format).toMatchObject({ failedCalls: 0, okfInvalid: 0 });
    expect(run.metrics.retrieval!.recallAtK).toBeGreaterThan(0.5);
    expect(run.metrics.unanswerable!.notFoundRate).toBe(1);
    expect(run.metrics.citations!.cases).toBe(16);
    expect(run.routes.chat_answer).toBe("fake:fake-chat_answer");
    expect(run.versions.pipeline).toMatch(/^indexing\//);

    // stessa configurazione contro sé stessa: passa
    const gates = gatesSchema.parse(JSON.parse(await readFile(GATES, "utf8")));
    expect(compareRuns(run.metrics, run.metrics, gates).passed).toBe(true);
  }, 120_000);
});

describe("soglie del cambio modello", () => {
  const gates = gatesSchema.parse({
    absolute: { "permissions.leaks": { max: 0 } },
    relative: {
      "citations.falseAccepted": { direction: "lower", tolerance: 0 },
      "retrieval.recallAtK": { direction: "higher", tolerance: 0.02 },
    },
  });
  const baseline = { permissions: { leaks: 0 }, citations: { falseAccepted: 1 }, retrieval: { recallAtK: 0.9 } };

  it("passa entro la tolleranza", () => {
    const r = compareRuns({ permissions: { leaks: 0 }, citations: { falseAccepted: 1 }, retrieval: { recallAtK: 0.885 } }, baseline, gates);
    expect(r.passed).toBe(true);
  });

  it("blocca un contenuto trapelato, una citazione falsa accettata in più o un recupero peggiore", () => {
    const fails = (m: object) =>
      compareRuns({ ...baseline, ...m }, baseline, gates)
        .results.filter((r) => !r.ok)
        .map((r) => r.metric);
    expect(fails({ permissions: { leaks: 1 } })).toEqual(["permissions.leaks"]);
    expect(fails({ citations: { falseAccepted: 2 } })).toEqual(["citations.falseAccepted"]);
    expect(fails({ retrieval: { recallAtK: 0.8 } })).toEqual(["retrieval.recallAtK"]);
    // una metrica mancante nel candidato blocca il cambio
    expect(fails({ retrieval: {} })).toEqual(["retrieval.recallAtK"]);
  });

  it("senza baseline valgono solo le soglie assolute", () => {
    expect(compareRuns({ permissions: { leaks: 0 } }, null, gates).results.map((r) => r.metric)).toEqual(["permissions.leaks"]);
  });
});
