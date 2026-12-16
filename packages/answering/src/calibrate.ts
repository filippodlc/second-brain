import type { VerificationStatus } from "@sb/shared";
import { replayDecision, type ClaimSignals, type FactcheckThresholds } from "./factcheck/policy.ts";

// ---------------------------------------------------------------------------
// Taratura delle soglie del fact checking
// ---------------------------------------------------------------------------

/** Citazione etichettata a mano con i segnali raccolti chiamando sempre giudice e secondo parere. */
export interface LabeledCitation {
  id: string;
  /** true: la fonte sostiene l'affermazione; false o partial: no (una conferma sarebbe un falso accettato). */
  label: "true" | "false" | "partial";
  signals: ClaimSignals;
}

export interface FactcheckScore {
  cases: number;
  /** Citazioni false o parziali confermate dalla macchina: la metrica più importante. */
  falseAccepted: number;
  /** Citazioni vere rifiutate. */
  trueRejected: number;
  /** Casi mandati in revisione umana: il lavoro che le soglie lasciano alle persone. */
  inReview: number;
  judgeCalls: number;
  secondOpinions: number;
  trueConfirmedRate: number;
}

export function scoreThresholds(cases: readonly LabeledCitation[], th: FactcheckThresholds): FactcheckScore {
  let falseAccepted = 0;
  let trueRejected = 0;
  let inReview = 0;
  let judgeCalls = 0;
  let secondOpinions = 0;
  let trueConfirmed = 0;
  let positives = 0;
  for (const c of cases) {
    const r = replayDecision(c.signals, th);
    const outcome: VerificationStatus = r.decision.outcome;
    if (r.usedJudge) judgeCalls++;
    if (r.usedSecondOpinion) secondOpinions++;
    if (outcome === "in_review") inReview++;
    if (c.label === "true") {
      positives++;
      if (outcome === "rejected") trueRejected++;
      if (outcome === "machine_confirmed") trueConfirmed++;
    } else if (outcome === "machine_confirmed") {
      falseAccepted++;
    }
  }
  return {
    cases: cases.length,
    falseAccepted,
    trueRejected,
    inReview,
    judgeCalls,
    secondOpinions,
    trueConfirmedRate: positives ? Math.round((trueConfirmed / positives) * 1000) / 1000 : 0,
  };
}

/** Valori provati per ogni soglia. 1 (conferma) e 0 (rifiuto) spengono di fatto il pre-filtro in quel verso. */
export const THRESHOLD_GRID = {
  prefilterConfirm: [0.9, 0.93, 0.95, 0.97, 0.99, 1],
  prefilterReject: [0, 0.01, 0.03, 0.05, 0.1],
  prefilterRejectMaxCoverage: [0.2, 0.3, 0.4, 0.5],
  judgeConfirm: [0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95],
  secondOpinionBelow: [0.5, 0.6, 0.7, 0.8, 0.85, 0.9, 0.95],
  paraphraseMinSimilarity: [null, 0.2, 0.3, 0.4, 0.5],
} as const satisfies { [K in keyof FactcheckThresholds]: ReadonlyArray<FactcheckThresholds[K]> };

function* grid(): Generator<FactcheckThresholds> {
  const g = THRESHOLD_GRID;
  for (const prefilterConfirm of g.prefilterConfirm)
    for (const prefilterReject of g.prefilterReject)
      for (const prefilterRejectMaxCoverage of g.prefilterRejectMaxCoverage)
        for (const judgeConfirm of g.judgeConfirm)
          for (const secondOpinionBelow of g.secondOpinionBelow)
            for (const paraphraseMinSimilarity of g.paraphraseMinSimilarity)
              yield { prefilterConfirm, prefilterReject, prefilterRejectMaxCoverage, judgeConfirm, secondOpinionBelow, paraphraseMinSimilarity };
}

/** Distanza dalle soglie attuali: a parità di risultato si preferisce cambiare il meno possibile. */
function distance(a: FactcheckThresholds, b: FactcheckThresholds): number {
  const sim = (x: number | null) => (x === null ? 0 : x);
  return (
    Math.abs(a.prefilterConfirm - b.prefilterConfirm) +
    Math.abs(a.prefilterReject - b.prefilterReject) +
    Math.abs(a.prefilterRejectMaxCoverage - b.prefilterRejectMaxCoverage) +
    Math.abs(a.judgeConfirm - b.judgeConfirm) +
    Math.abs(a.secondOpinionBelow - b.secondOpinionBelow) +
    Math.abs(sim(a.paraphraseMinSimilarity) - sim(b.paraphraseMinSimilarity)) +
    ((a.paraphraseMinSimilarity === null) !== (b.paraphraseMinSimilarity === null) ? 0.5 : 0)
  );
}

export interface FactcheckCalibration {
  current: { thresholds: FactcheckThresholds; score: FactcheckScore };
  recommended: { thresholds: FactcheckThresholds; score: FactcheckScore };
  /** Le migliori alternative, nell'ordine di preferenza. */
  alternatives: Array<{ thresholds: FactcheckThresholds; score: FactcheckScore }>;
  combinations: number;
  warnings: string[];
}

/**
 * Cerca le soglie migliori sui segnali già raccolti, senza chiamare modelli. Ordine di preferenza:
 * meno citazioni false accettate (mai più delle soglie attuali), meno vere rifiutate, meno casi in revisione
 * umana, meno chiamate al giudice e al secondo parere (costo), e infine le soglie più vicine alle attuali.
 */
export function calibrateFactcheck(
  cases: readonly LabeledCitation[],
  current: FactcheckThresholds,
  options: { top?: number; minCases?: number } = {},
): FactcheckCalibration {
  const currentScore = scoreThresholds(cases, current);
  const ranked: Array<{ thresholds: FactcheckThresholds; score: FactcheckScore; d: number }> = [];
  let combinations = 0;
  for (const th of grid()) {
    combinations++;
    const score = scoreThresholds(cases, th);
    if (score.falseAccepted > currentScore.falseAccepted) continue;
    ranked.push({ thresholds: th, score, d: distance(th, current) });
  }
  ranked.push({ thresholds: current, score: currentScore, d: 0 });
  ranked.sort(
    (a, b) =>
      a.score.falseAccepted - b.score.falseAccepted ||
      a.score.trueRejected - b.score.trueRejected ||
      a.score.inReview - b.score.inReview ||
      a.score.judgeCalls + a.score.secondOpinions - (b.score.judgeCalls + b.score.secondOpinions) ||
      a.d - b.d,
  );
  const warnings: string[] = [];
  const minCases = options.minCases ?? 100;
  const negatives = cases.filter((c) => c.label !== "true").length;
  if (cases.length < minCases) {
    warnings.push(`solo ${cases.length} citazioni etichettate: con meno di ${minCases} casi le soglie scelte rischiano di adattarsi al campione`);
  }
  if (negatives < Math.max(10, cases.length * 0.2)) {
    warnings.push(`solo ${negatives} citazioni false o parziali: servono trappole (numeri, date, negazioni) per misurare i falsi accettati`);
  }
  if (!cases.some((c) => c.signals.prefilter)) warnings.push("nessun segnale del pre-filtro: le soglie prefilter* non sono state misurate");
  const best = ranked[0]!;
  return {
    current: { thresholds: current, score: currentScore },
    recommended: { thresholds: best.thresholds, score: best.score },
    alternatives: ranked.slice(1, 1 + (options.top ?? 5)).map(({ thresholds, score }) => ({ thresholds, score })),
    combinations,
    warnings,
  };
}

/** Le soglie come righe di .env. */
export function thresholdsToEnv(th: FactcheckThresholds): string {
  return [
    `FACTCHECK_PREFILTER_CONFIRM=${th.prefilterConfirm}`,
    `FACTCHECK_PREFILTER_REJECT=${th.prefilterReject}`,
    `FACTCHECK_PREFILTER_REJECT_MAX_COVERAGE=${th.prefilterRejectMaxCoverage}`,
    `FACTCHECK_JUDGE_CONFIRM=${th.judgeConfirm}`,
    `FACTCHECK_SECOND_OPINION_BELOW=${th.secondOpinionBelow}`,
    `FACTCHECK_PARAPHRASE_MIN_SIMILARITY=${th.paraphraseMinSimilarity ?? "off"}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Taratura dello smistamento delle domande
// ---------------------------------------------------------------------------

export interface LabeledRouting {
  id: string;
  expected: "semplice" | "sintesi";
  /** Probabilità di sintesi data dal modello decisionale (null se non configurato o fallito). */
  probability: number | null;
  /** Decisione delle regole di riserva. */
  rules: "semplice" | "sintesi";
}

export interface RoutingCalibration {
  cases: number;
  measured: number;
  /** Errori pesati: una sintesi mandata al modello economico costa `synthesisMissWeight`, il contrario 1. */
  current: { threshold: number; accuracy: number; synthesisToFast: number; simpleToCapable: number; cost: number } | null;
  recommended: { threshold: number; accuracy: number; synthesisToFast: number; simpleToCapable: number; cost: number } | null;
  rules: { accuracy: number; synthesisToFast: number; simpleToCapable: number };
  warnings: string[];
}

/**
 * Soglia di ROUTING_SYNTHESIS_THRESHOLD che minimizza gli errori pesati: una domanda di sintesi data al modello
 * economico peggiora la risposta, una semplice data al modello capace costa solo di più.
 */
export function calibrateRouting(
  cases: readonly LabeledRouting[],
  currentThreshold: number,
  options: { synthesisMissWeight?: number } = {},
): RoutingCalibration {
  const w = options.synthesisMissWeight ?? 2;
  const measured = cases.filter((c) => c.probability !== null);
  const evaluate = (threshold: number) => {
    let synthesisToFast = 0;
    let simpleToCapable = 0;
    for (const c of measured) {
      const capable = c.probability! >= threshold;
      if (c.expected === "sintesi" && !capable) synthesisToFast++;
      if (c.expected === "semplice" && capable) simpleToCapable++;
    }
    const errors = synthesisToFast + simpleToCapable;
    return {
      threshold,
      accuracy: measured.length ? Math.round((1 - errors / measured.length) * 1000) / 1000 : 0,
      synthesisToFast,
      simpleToCapable,
      cost: synthesisToFast * w + simpleToCapable,
    };
  };
  const rulesErr = { synthesisToFast: 0, simpleToCapable: 0 };
  for (const c of cases) {
    if (c.expected === "sintesi" && c.rules === "semplice") rulesErr.synthesisToFast++;
    if (c.expected === "semplice" && c.rules === "sintesi") rulesErr.simpleToCapable++;
  }
  const warnings: string[] = [];
  if (!measured.length) warnings.push("modello decisionale non configurato: si misurano solo le regole di riserva");
  if (cases.length < 50) warnings.push(`solo ${cases.length} domande etichettate: la soglia è indicativa`);
  let recommended: RoutingCalibration["recommended"] = null;
  if (measured.length) {
    for (let t = 0.05; t <= 0.951; t += 0.05) {
      const r = evaluate(Math.round(t * 100) / 100);
      if (!recommended || r.cost < recommended.cost || (r.cost === recommended.cost && Math.abs(r.threshold - 0.5) < Math.abs(recommended.threshold - 0.5))) {
        recommended = r;
      }
    }
  }
  return {
    cases: cases.length,
    measured: measured.length,
    current: measured.length ? evaluate(currentThreshold) : null,
    recommended,
    rules: {
      accuracy: cases.length ? Math.round((1 - (rulesErr.synthesisToFast + rulesErr.simpleToCapable) / cases.length) * 1000) / 1000 : 0,
      ...rulesErr,
    },
    warnings,
  };
}
