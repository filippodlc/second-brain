import { describe, expect, it } from "vitest";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import {
  checkCitation,
  DEFAULT_THRESHOLDS,
  decideClaim,
  deterministicSignals,
  extractClaims,
  extractNumbers,
  fakeAnsweringResponder,
  fakeDecider,
  numbersFoundIn,
  thresholdsFromEnv,
  tokenCoverage,
  type ClaimSignals,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";

function gateway(options: { prefilter?: boolean } = {}) {
  const routes = loadModelConfig({ MODELS_FAKE: "1" }).routes;
  if (options.prefilter === false) routes.citation_prefilter = { provider: "none", model: "none" };
  const fake = new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider });
  return { fake, gw: new ModelGateway({ adapters: [fake], routes, embeddingDimensions: 32 }) };
}

describe("testo", () => {
  it("numeri normalizzati: migliaia, decimali, date, mesi e numeri in lettere", () => {
    expect(extractNumbers("Canone di 120.000 euro, SLA 99,5%")).toEqual(expect.arrayContaining(["120000", "99.5"]));
    expect(extractNumbers("firmato il 01/03/2026")).toContain("1/3/2026");
    expect(extractNumbers("il 1 marzo 2026")).toEqual(expect.arrayContaining(["1", "2026", "mese:3"]));
    expect(extractNumbers("per quattro settimane")).toContain("4");
    expect(numbersFoundIn("firmato il 1 maggio 2026", "firmato il 1 marzo 2026")).toMatchObject({ numeric: true, found: false, missing: ["mese:5"] });
    expect(numbersFoundIn("canone di 120000 euro", "Il canone è di 120.000 euro")).toMatchObject({ found: true });
    expect(numbersFoundIn("nessun numero qui", "x")).toEqual({ numeric: false, found: true, missing: [] });
  });

  it("copertura delle parole significative, con radice e senza accenti", () => {
    expect(tokenCoverage("Le ferie si chiedono dal portale", "Le ferie si chiedono dal portale HR")).toBe(1);
    expect(tokenCoverage("rilasci il venerdì", "Si rilascia il martedì")).toBe(0.5);
  });
});

describe("affermazioni", () => {
  it("una affermazione per frase con le sue note; titoli, definizioni e frasi senza note restano fuori", () => {
    const body = [
      "## Durata",
      "Il contratto dura 24 mesi. [^a1-c0] Il rinnovo è tacito [^a1-c0][^a1-c2].",
      "",
      "- Il recesso richiede **60 giorni** di preavviso [^a1-c1].",
      "Frase senza fonte.",
      "",
      "[^a1-c0]: contratto.pdf, «Durata»",
    ].join("\n");
    const { claims, uncited } = extractClaims(body);
    expect(claims).toEqual([
      { index: 0, text: "Il contratto dura 24 mesi.", sourceKeys: ["a1-c0"] },
      { index: 1, text: "Il rinnovo è tacito.", sourceKeys: ["a1-c0", "a1-c2"] },
      { index: 2, text: "Il recesso richiede 60 giorni di preavviso.", sourceKeys: ["a1-c1"] },
    ]);
    expect(uncited).toEqual(["Frase senza fonte."]);
  });
});

const base = (over: Partial<ClaimSignals> = {}): ClaimSignals => ({
  structural: { ok: true },
  access: { ok: true },
  noteSource: false,
  textMatch: { literal: false, coverage: 0.9, similarity: 0.8, numeric: false, numbersFound: true, missingNumbers: [] },
  ...over,
});
const judge = (verdict: "supported" | "partially_supported" | "contradicted" | "not_found", confidence = 0.95, evidenceFound = true) => ({
  verdict,
  confidence,
  evidenceFound,
});

describe("decision model", () => {
  it("segue la tabella dell'architettura", () => {
    expect(decideClaim(base({ structural: { ok: false, problem: "hash_changed" } }))).toEqual({ outcome: "rejected", reason: "structural:hash_changed" });
    expect(decideClaim(base({ access: { ok: false } })).outcome).toBe("rejected");
    expect(decideClaim(base({ noteSource: true })).outcome).toBe("in_review");
    const literal = { literal: true, coverage: 1, similarity: 0.9, numeric: false, numbersFound: true, missingNumbers: [] };
    expect(decideClaim(base({ textMatch: literal, judge: judge("supported", 0.6) }))).toEqual({ outcome: "in_review", reason: "second_opinion_missing" });
    expect(decideClaim(base({ textMatch: literal, judge: judge("supported", 0.9) }))).toEqual({ outcome: "machine_confirmed", reason: "literal_supported" });
    expect(decideClaim(base({ judge: judge("supported", 0.95) }))).toEqual({ outcome: "machine_confirmed", reason: "paraphrase_supported" });
    expect(decideClaim(base({ judge: judge("supported", 0.82) })).outcome).toBe("in_review");
    expect(decideClaim(base({ judge: judge("partially_supported") })).reason).toBe("judge_partial");
    expect(decideClaim(base({ judge: judge("contradicted") }))).toEqual({ outcome: "rejected", reason: "judge_contradicted" });
    expect(decideClaim(base({ judge: judge("not_found"), secondOpinion: judge("supported") })).reason).toBe("discordant");
    expect(decideClaim(base({ judge: judge("supported"), secondOpinion: judge("partially_supported") })).reason).toBe("discordant");
    expect(decideClaim(base({ judge: judge("supported", 0.95, false) })).reason).toBe("evidence_not_in_source");
  });

  it("un valore numerico richiede il numero letterale e un secondo parere concorde", () => {
    const numeric = { literal: false, coverage: 0.9, similarity: 0.9, numeric: true, numbersFound: true, missingNumbers: [] };
    expect(decideClaim(base({ textMatch: numeric, judge: judge("supported") })).reason).toBe("second_opinion_missing");
    expect(decideClaim(base({ textMatch: numeric, judge: judge("supported"), secondOpinion: judge("supported") })).outcome).toBe("machine_confirmed");
    expect(decideClaim(base({ textMatch: { ...numeric, numbersFound: false, missingNumbers: ["60"] }, judge: judge("supported"), secondOpinion: judge("supported") })).reason).toBe("numeric_not_literal");
  });

  it("il pre-filtro decide da solo solo i casi netti, e mai senza un secondo segnale", () => {
    const literal = { literal: true, coverage: 1, similarity: 0.9, numeric: false, numbersFound: true, missingNumbers: [] };
    expect(decideClaim(base({ textMatch: literal, prefilter: { yes: 0.99 } }))).toEqual({ outcome: "machine_confirmed", reason: "prefilter_literal" });
    // probabilità alta ma parafrasi: serve il giudice
    expect(decideClaim(base({ prefilter: { yes: 0.99 } })).reason).toBe("no_judge");
    const weak = { literal: false, coverage: 0.1, similarity: 0.1, numeric: false, numbersFound: true, missingNumbers: [] };
    expect(decideClaim(base({ textMatch: weak, prefilter: { yes: 0.01 } }))).toEqual({ outcome: "rejected", reason: "prefilter_low" });
    // probabilità bassa ma testo molto simile: decide il giudice
    expect(decideClaim(base({ prefilter: { yes: 0.01 } })).reason).toBe("no_judge");
  });

  it("soglie dall'ambiente, con validazione", () => {
    expect(thresholdsFromEnv({})).toEqual(DEFAULT_THRESHOLDS);
    expect(thresholdsFromEnv({ FACTCHECK_JUDGE_CONFIRM: "0.9", FACTCHECK_PARAPHRASE_MIN_SIMILARITY: "off" })).toMatchObject({ judgeConfirm: 0.9, paraphraseMinSimilarity: null });
    expect(() => thresholdsFromEnv({ FACTCHECK_PREFILTER_CONFIRM: "2" })).toThrow();
  });
});

describe("controlli deterministici", () => {
  const source = (over: object = {}) => ({
    sourceKey: "k",
    kind: "document" as const,
    locator: {},
    documentHash: "h1",
    noteText: null,
    document: { id: "d", name: "x.md", spaceId: "s1", contentHash: "h1", status: "ready", readers: ["u1"] },
    passage: { chunkId: "c", text: "Il recesso richiede 60 giorni di preavviso tramite PEC.", before: "", after: "" },
    ...over,
  });

  it("struttura, hash e accesso", () => {
    const concept = { spaceId: "s1", spaceReaders: ["u1", "u2"] };
    expect(deterministicSignals(concept, "x", undefined).structural).toEqual({ ok: false, problem: "unknown_source" });
    expect(deterministicSignals(concept, "x", source({ documentHash: "vecchio" })).structural).toEqual({ ok: false, problem: "hash_changed" });
    expect(deterministicSignals(concept, "x", source({ passage: null })).structural).toEqual({ ok: false, problem: "passage_missing" });
    // fonte in un altro space, letta da meno persone dello space del concept
    const other = source({ document: { ...source().document, spaceId: "s2" } });
    expect(deterministicSignals(concept, "x", other).access.ok).toBe(false);
    expect(deterministicSignals({ spaceId: "s1", spaceReaders: ["u1"] }, "x", other).access.ok).toBe(true);
  });

  it("match letterale anche sulla citazione esatta del locator", () => {
    const s = deterministicSignals({ spaceId: "s1", spaceReaders: [] }, "Il recesso richiede 60 giorni di preavviso", source());
    expect(s.textMatch).toMatchObject({ literal: true, numeric: true, numbersFound: true });
    const q = deterministicSignals({ spaceId: "s1", spaceReaders: [] }, "Serve un preavviso", source({ locator: { quote: "60 giorni di preavviso" } }));
    expect(q.textMatch!.literal).toBe(true);
  });
});

describe("checkCitation con il fornitore finto", () => {
  const passage = "Il contratto quadro con il cliente Beta S.r.l. è stato firmato il 1 marzo 2026 e ha una durata di 24 mesi.";

  it("una data sbagliata non passa mai come confermata", async () => {
    const { gw } = gateway();
    const r = await checkCitation(gw, { orgId: ORG }, { claim: "Il contratto con Beta S.r.l. è stato firmato il 1 maggio 2026.", passage });
    expect(r.decision.outcome).not.toBe("machine_confirmed");
    expect(r.signals.textMatch!.missingNumbers).toEqual(["mese:5"]);
  });

  it("citazione letterale: il pre-filtro conferma senza chiamare il giudice LLM", async () => {
    const { gw, fake } = gateway();
    const r = await checkCitation(gw, { orgId: ORG }, { claim: "Il contratto quadro con il cliente Beta S.r.l. è stato firmato il 1 marzo 2026", passage });
    expect(r.decision).toEqual({ outcome: "machine_confirmed", reason: "prefilter_literal" });
    expect(fake.calls.filter((c) => c.task === "citation_judge")).toHaveLength(0);
    expect(fake.decisions.map((d) => d.task)).toEqual(["citation_prefilter"]);
  });

  it("senza modello decisionale decide il giudice LLM, con secondo parere sui numeri", async () => {
    const { gw, fake } = gateway({ prefilter: false });
    const r = await checkCitation(gw, { orgId: ORG }, { claim: "Il contratto con Beta S.r.l. è stato firmato il 1 marzo 2026 e dura 24 mesi.", passage });
    expect(r.signals.prefilter).toBeUndefined();
    expect(fake.decisions).toHaveLength(0);
    expect(fake.calls.map((c) => c.task)).toEqual(["citation_judge", "citation_second_opinion"]);
    expect(r.decision.outcome).toBe("machine_confirmed");
  });

  it("se il pre-filtro fallisce si passa al giudice", async () => {
    const broken = new FakeAdapter({
      respond: fakeAnsweringResponder,
      decide: () => {
        throw new Error("servizio non raggiungibile");
      },
    });
    const gw = new ModelGateway({ adapters: [broken], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: 32 });
    const r = await checkCitation(gw, { orgId: ORG }, { claim: "Il contratto dura 24 mesi.", passage });
    expect(r.signals.prefilter).toBeUndefined();
    expect(r.signals.judge).toBeDefined();
  });
});
