import { describe, expect, it } from "vitest";
import { FakeAdapter, loadModelConfig, ModelGateway } from "@sb/models";
import {
  calibrateFactcheck,
  calibrateRouting,
  checkCitation,
  compareShadowSample,
  DEFAULT_THRESHOLDS,
  fakeAnsweringResponder,
  fakeDecider,
  replayDecision,
  scoreThresholds,
  structuralComparison,
  thresholdsToEnv,
  type ClaimSignals,
  type FactcheckThresholds,
  type LabeledCitation,
} from "../src/index.ts";

const ORG = "00000000-0000-0000-0000-000000000001";

function gateway() {
  const fake = new FakeAdapter({ respond: fakeAnsweringResponder, decide: fakeDecider });
  return { fake, gw: new ModelGateway({ adapters: [fake], routes: loadModelConfig({ MODELS_FAKE: "1" }).routes, embeddingDimensions: 32 }) };
}

const CASES = [
  { claim: "La nota spese si presenta entro 30 giorni dalla fine della trasferta.", passage: "La nota spese si presenta dal portale entro 30 giorni dalla fine della trasferta." },
  { claim: "La nota spese si presenta entro 60 giorni dalla fine della trasferta.", passage: "La nota spese si presenta dal portale entro 30 giorni dalla fine della trasferta." },
  { claim: "I rilasci si fanno il martedì e il giovedì.", passage: "I rilasci in produzione si fanno il martedì e il giovedì, mai il venerdì." },
  { claim: "Il buddy affianca il nuovo arrivato.", passage: "Il nuovo sviluppatore viene affiancato da un buddy del proprio team per le prime quattro settimane." },
  { claim: "Il canone comprende gli sviluppi aggiuntivi.", passage: "Il canone annuo è di 120.000 euro. Gli sviluppi aggiuntivi si pagano a giornata." },
];

const signals = (s: Partial<ClaimSignals>): ClaimSignals => ({
  structural: { ok: true },
  access: { ok: true },
  noteSource: false,
  textMatch: { literal: false, coverage: 0.6, similarity: 0.5, numeric: false, numbersFound: true, missingNumbers: [] },
  ...s,
});

describe("taratura del fact checking", () => {
  it("i segnali raccolti una volta riproducono l'esito della verifica con qualsiasi soglia", async () => {
    const { gw } = gateway();
    const variants: FactcheckThresholds[] = [
      DEFAULT_THRESHOLDS,
      { ...DEFAULT_THRESHOLDS, prefilterConfirm: 0.9, judgeConfirm: 0.6, secondOpinionBelow: 0.95 },
      { ...DEFAULT_THRESHOLDS, prefilterReject: 0.1, prefilterRejectMaxCoverage: 0.5, paraphraseMinSimilarity: null },
      { ...DEFAULT_THRESHOLDS, prefilterConfirm: 1, prefilterReject: 0, judgeConfirm: 0.95, secondOpinionBelow: 0.5 },
    ];
    for (const c of CASES) {
      const collected = await checkCitation(gw, { orgId: ORG }, c, DEFAULT_THRESHOLDS, { collectAll: true });
      for (const th of variants) {
        const direct = await checkCitation(gw, { orgId: ORG }, c, th);
        const replay = replayDecision(collected.signals, th);
        expect(replay.decision).toEqual(direct.decision);
        expect(replay.usedJudge).toBe(!!direct.signals.judge);
        expect(replay.usedSecondOpinion).toBe(!!direct.signals.secondOpinion);
      }
    }
  });

  it("propone soglie senza più false accettate delle attuali, e a parità meno revisioni", () => {
    const cases: LabeledCitation[] = [
      // vera, giudice sicuro su una parafrasi: con judgeConfirm più basso si conferma invece di andare in revisione
      { id: "t1", label: "true", signals: signals({ judge: { verdict: "supported", confidence: 0.82, evidenceFound: true }, secondOpinion: { verdict: "supported", confidence: 0.9, evidenceFound: true } }) },
      { id: "t2", label: "true", signals: signals({ judge: { verdict: "supported", confidence: 0.83, evidenceFound: true }, secondOpinion: { verdict: "supported", confidence: 0.9, evidenceFound: true } }) },
      // falsa con giudice ingannato a confidenza media: una soglia troppo bassa la accetterebbe
      { id: "f1", label: "false", signals: signals({ judge: { verdict: "supported", confidence: 0.7, evidenceFound: true }, secondOpinion: { verdict: "supported", confidence: 0.7, evidenceFound: true } }) },
      { id: "f2", label: "false", signals: signals({ judge: { verdict: "contradicted", confidence: 0.9, evidenceFound: true } }) },
    ];
    const current = DEFAULT_THRESHOLDS;
    const res = calibrateFactcheck(cases, current, { minCases: 2 });
    expect(res.current.score).toMatchObject({ falseAccepted: 0, inReview: 3 });
    expect(res.recommended.score.falseAccepted).toBe(0);
    expect(res.recommended.score.inReview).toBe(1);
    expect(res.recommended.thresholds.judgeConfirm).toBeGreaterThan(0.7);
    expect(res.recommended.thresholds.judgeConfirm).toBeLessThanOrEqual(0.8);
    expect(res.alternatives.every((a) => a.score.falseAccepted === 0)).toBe(true);
    expect(res.warnings.some((w) => w.includes("false o parziali"))).toBe(true);
    expect(thresholdsToEnv(res.recommended.thresholds)).toContain(`FACTCHECK_JUDGE_CONFIRM=${res.recommended.thresholds.judgeConfirm}`);
    expect(scoreThresholds(cases, { ...current, judgeConfirm: 0.6 }).falseAccepted).toBe(1);
  });

  it("smistamento: soglia con meno errori pesati, confrontata con le regole", () => {
    const res = calibrateRouting(
      [
        { id: "1", expected: "semplice", probability: 0.2, rules: "semplice" },
        { id: "2", expected: "semplice", probability: 0.55, rules: "semplice" },
        { id: "3", expected: "sintesi", probability: 0.4, rules: "semplice" },
        { id: "4", expected: "sintesi", probability: 0.9, rules: "sintesi" },
      ],
      0.5,
    );
    expect(res.current).toMatchObject({ synthesisToFast: 1, simpleToCapable: 1 });
    // una sintesi persa pesa il doppio: meglio mandare la domanda dubbia al modello capace
    expect(res.recommended).toMatchObject({ synthesisToFast: 0, simpleToCapable: 1 });
    expect(res.recommended!.threshold).toBeLessThanOrEqual(0.4);
    expect(res.rules).toMatchObject({ accuracy: 0.75, synthesisToFast: 1 });
  });
});

describe("confronto dei campioni shadow", () => {
  it("strutturale per decisioni, verdetti ed errori del candidato", () => {
    const base = { request: {}, primaryOutput: null, candidateOutput: null };
    expect(structuralComparison({ ...base, task: "citation_judge", kind: "json", primaryOutput: { verdict: "supported" }, candidateOutput: { verdict: "supported", confidence: 0.2 } })).toMatchObject({ agree: true, method: "field" });
    expect(structuralComparison({ ...base, task: "citation_judge", kind: "json", primaryOutput: { verdict: "supported" }, candidateOutput: { verdict: "contradicted" } })).toMatchObject({ agree: false });
    expect(
      structuralComparison({
        ...base,
        task: "query_routing",
        kind: "decision",
        primaryOutput: { tipo: { type: "choice", choice: "sintesi" } },
        candidateOutput: { tipo: { type: "choice", choice: "semplice" } },
      }),
    ).toMatchObject({ agree: false, method: "decision", detail: "diverse: tipo" });
    expect(
      structuralComparison({ ...base, task: "citation_prefilter", kind: "decision", primaryOutput: { s: { type: "noul", yes: 0.8 } }, candidateOutput: { s: { type: "noul", yes: 0.6 } } }),
    ).toMatchObject({ agree: true });
    expect(structuralComparison({ ...base, task: "chat_answer", kind: "json", primaryOutput: { answer: "x" }, candidateError: "timeout" })).toMatchObject({ agree: false, preferred: "primary", method: "error" });
    expect(structuralComparison({ ...base, task: "chat_answer", kind: "json", primaryOutput: { answer: "x" }, candidateOutput: { answer: "y" } })).toBeNull();
  });

  it("per i testi decide il giudice fisso, senza sapere quale risposta è del candidato", async () => {
    const { gw, fake } = gateway();
    const request = { system: "riassumi", prompt: "Il contratto dura 24 mesi e il recesso richiede 60 giorni di preavviso." };
    const better = { summary: "Il contratto dura 24 mesi; recesso con 60 giorni di preavviso." };
    const worse = { summary: "Contratto." };
    const outcomes = [];
    for (const id of ["a", "b", "c", "d", "e", "f"]) {
      outcomes.push(await compareShadowSample(gw, { orgId: ORG }, { id, task: "chunk_summary", kind: "json", request, primaryOutput: worse, candidateOutput: better }));
    }
    expect(outcomes.every((o) => o.method === "judge" && o.preferred === "candidate" && !o.agree)).toBe(true);
    // l'ordine A/B cambia da un campione all'altro
    const firstIsCandidate = fake.calls.filter((c) => c.task === "eval_judge").map((c) => c.req.prompt.indexOf("24 mesi; recesso") < c.req.prompt.indexOf("Contratto."));
    expect(new Set(firstIsCandidate).size).toBe(2);
    expect(await compareShadowSample(gw, { orgId: ORG }, { task: "chunk_summary", kind: "json", request, primaryOutput: better, candidateOutput: better })).toMatchObject({ agree: true, preferred: "tie" });
  });
});
