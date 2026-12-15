import { describe, expect, it } from "vitest";
import type { ChunkHit, ConceptHit } from "@sb/db";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import {
  answerFromPassages,
  fakeAnsweringResponder,
  fakeDecider,
  fuseRankings,
  NOT_FOUND_ANSWER,
  resolveAnswerCitations,
  routeByRules,
  routeQuestion,
  type SearchResultItem,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";

const chunk = (id: string, content: string, documentName = "doc.md"): ChunkHit => ({
  kind: "chunk",
  chunkId: id,
  documentId: `d-${documentName}`,
  documentName,
  spaceId: "s",
  folderId: null,
  ordinal: 0,
  headingPath: ["Sezione"],
  content,
  locator: { start: 0, end: content.length },
  score: 0,
});
const item = (hit: ChunkHit): SearchResultItem<ChunkHit> => ({ hit, score: 1, ranks: {}, path: ["Space"] });

describe("fusione delle classifiche", () => {
  it("RRF: un risultato presente in entrambe le liste sale in cima", () => {
    const a = chunk("a", "a");
    const b = chunk("b", "b");
    const c = chunk("c", "c");
    const fused = fuseRankings({ fullText: [a, b], vector: [c, b] });
    expect(fused.map((r) => (r.hit as ChunkHit).chunkId)).toEqual(["b", "a", "c"]);
    expect(fused[0]!.ranks).toEqual({ fullText: 2, vector: 2 });
  });

  it("fonde anche i concept, per id", () => {
    const k = { kind: "concept", conceptId: "k1", score: 0.9 } as ConceptHit;
    expect(fuseRankings({ fullText: [k], vector: [k] })).toHaveLength(1);
  });
});

describe("citazioni della risposta", () => {
  const passages = [
    { marker: "P1", hit: chunk("c1", "Primo passaggio"), path: ["S"] },
    { marker: "P2", hit: chunk("c2", "Secondo passaggio", "altro.md"), path: ["S"] },
  ];

  it("rinumera nell'ordine di comparsa, toglie le note inventate e conta le frasi senza nota", () => {
    const r = resolveAnswerCitations("Primo fatto [^P2]. Secondo fatto [^P9]. Terzo fatto [^P1][^P2].\n\n[^P1]: def", passages);
    expect(r.answer).toBe("Primo fatto [^1]. Secondo fatto. Terzo fatto [^2][^1].");
    expect(r.citations.map((c) => [c.marker, c.chunkId, c.documentName])).toEqual([
      ["1", "c2", "altro.md"],
      ["2", "c1", "doc.md"],
    ]);
    expect(r.droppedMarkers).toEqual(["P9"]);
    expect(r.uncitedSentences).toBe(1);
  });
});

describe("smistamento", () => {
  it("regole: fatto puntuale al modello economico, sintesi al modello capace", () => {
    expect(routeByRules("Entro quanti giorni si presenta la nota spese?").tier).toBe("fast");
    expect(routeByRules("Confronta la politica ferie con quella dei permessi").tier).toBe("capable");
    expect(routeByRules("Quanto dura? E quanto costa?").reason).toBe("multiple_questions");
  });

  it("con il modello decisionale usa la probabilità calibrata e la soglia", async () => {
    const fake = new FakeAdapter({
      decide: () => ({ tipo: { type: "choice", choice: "sintesi", confidence: 0.6, probabilities: { sintesi: 0.6, semplice: 0.4 } } }),
    });
    const gw = new ModelGateway({ adapters: [fake], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: 8 });
    const r = await routeQuestion(gw, { orgId: ORG }, { question: "Quanto dura il contratto?", passages: [] });
    expect(r).toMatchObject({ tier: "capable", task: "chat_answer", by: "decision_model", synthesisProbability: 0.6 });
    const high = await routeQuestion(gw, { orgId: ORG }, { question: "Quanto dura il contratto?", passages: [] }, { synthesisThreshold: 0.7 });
    expect(high.tier).toBe("fast");
    expect(fake.decisions[0]!.task).toBe("query_routing");
  });

  it("senza modello decisionale (provider none) decidono le regole, senza chiamate", async () => {
    const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
    routes.query_routing = { provider: "none", model: "none" };
    const fake = new FakeAdapter({ decide: () => ({}) });
    const gw = new ModelGateway({ adapters: [fake], routes, embeddingDimensions: 8 });
    expect((await routeQuestion(gw, { orgId: ORG }, { question: "Quanto dura?", passages: [] })).by).toBe("rules");
    expect(fake.decisions).toHaveLength(0);
  });
});

describe("risposta con il fornitore finto", () => {
  const gw = () =>
    new ModelGateway({
      adapters: [new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider })],
      routes: loadModelConfig({ MODELS_FAKE: "1" }).routes,
      embeddingDimensions: 8,
    });

  it("risponde citando il passaggio giusto", async () => {
    const out = await answerFromPassages(gw(), { orgId: ORG }, {
      question: "Quanti giorni di ferie ha un dipendente a tempo pieno?",
      passages: [item(chunk("x", "Le note spese vanno presentate entro 30 giorni.")), item(chunk("y", "Ogni dipendente a tempo pieno ha diritto a 26 giorni di ferie all'anno.", "ferie.md"))],
    });
    expect(out.found).toBe(true);
    expect(out.answer).toContain("26 giorni");
    expect(out.citations.map((c) => c.documentName)).toEqual(["ferie.md"]);
    expect(out.routing.task).toBe("chat_answer_fast");
  });

  it("senza passaggi pertinenti dice che non ha trovato nulla", async () => {
    const out = await answerFromPassages(gw(), { orgId: ORG }, {
      question: "Qual è il budget di marketing del 2027?",
      passages: [item(chunk("x", "Le note spese vanno presentate entro 30 giorni."))],
    });
    expect(out).toMatchObject({ found: false, answer: NOT_FOUND_ANSWER, citations: [] });
  });
});
