import type { VerificationStatus } from "@sb/shared";

export const JUDGE_VERDICTS = ["supported", "partially_supported", "contradicted", "not_found"] as const;
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

export interface JudgeSignal {
  verdict: JudgeVerdict;
  /** 0-1, dichiarata dal giudice. */
  confidence: number;
  /** La frase indicata dal giudice come prova compare davvero nel passaggio. */
  evidenceFound: boolean;
  model?: string;
}

/** Tutti i segnali raccolti per una coppia affermazione-fonte. */
export interface ClaimSignals {
  structural: { ok: true } | { ok: false; problem: "unknown_source" | "document_missing" | "hash_changed" | "passage_missing" };
  access: { ok: boolean };
  /** Fonte di tipo nota firmata: una dichiarazione, non un documento. */
  noteSource: boolean;
  textMatch?: {
    /** L'affermazione (o la citazione esatta del locator, o il testo tra virgolette) compare letteralmente. */
    literal: boolean;
    /** Quota delle parole significative dell'affermazione presenti nel passaggio. */
    coverage: number;
    /** Similarità tra embedding di affermazione e passaggio, se disponibile. */
    similarity: number | null;
    numeric: boolean;
    /** Tutti i numeri dell'affermazione compaiono nel passaggio. */
    numbersFound: boolean;
    missingNumbers: string[];
  };
  /** Probabilità del modello decisionale che il passaggio sostenga l'affermazione. */
  prefilter?: { yes: number; model?: string };
  judge?: JudgeSignal;
  secondOpinion?: JudgeSignal;
}

/**
 * Soglie del decision model. Partono come regole esplicite e vanno tarate sul set di test del giudice
 * citazioni, misurando soprattutto quante citazioni false passano come confermate.
 */
export interface FactcheckThresholds {
  /** Pre-filtro: sopra questa probabilità, con match letterale, la citazione è confermata senza giudice LLM. */
  prefilterConfirm: number;
  /** Pre-filtro: sotto questa probabilità, se anche il match testuale è debole, la citazione è rifiutata. */
  prefilterReject: number;
  /** Copertura testuale massima per accettare il rifiuto del pre-filtro: il modello decisionale non decide mai da solo. */
  prefilterRejectMaxCoverage: number;
  /** Confidenza del giudice per confermare una parafrasi. */
  judgeConfirm: number;
  /** Sotto questa confidenza si chiede un secondo parere. */
  secondOpinionBelow: number;
  /** Similarità minima tra embedding per confermare una parafrasi (null: non usata). */
  paraphraseMinSimilarity: number | null;
}

export const DEFAULT_THRESHOLDS: FactcheckThresholds = {
  prefilterConfirm: 0.97,
  prefilterReject: 0.03,
  prefilterRejectMaxCoverage: 0.3,
  judgeConfirm: 0.85,
  secondOpinionBelow: 0.8,
  paraphraseMinSimilarity: 0.3,
};

export function thresholdsFromEnv(env: Record<string, string | undefined> = process.env): FactcheckThresholds {
  const num = (key: string, fallback: number) => {
    const raw = env[key];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${key} deve essere un numero tra 0 e 1`);
    return n;
  };
  const sim = env.FACTCHECK_PARAPHRASE_MIN_SIMILARITY;
  return {
    prefilterConfirm: num("FACTCHECK_PREFILTER_CONFIRM", DEFAULT_THRESHOLDS.prefilterConfirm),
    prefilterReject: num("FACTCHECK_PREFILTER_REJECT", DEFAULT_THRESHOLDS.prefilterReject),
    prefilterRejectMaxCoverage: num("FACTCHECK_PREFILTER_REJECT_MAX_COVERAGE", DEFAULT_THRESHOLDS.prefilterRejectMaxCoverage),
    judgeConfirm: num("FACTCHECK_JUDGE_CONFIRM", DEFAULT_THRESHOLDS.judgeConfirm),
    secondOpinionBelow: num("FACTCHECK_SECOND_OPINION_BELOW", DEFAULT_THRESHOLDS.secondOpinionBelow),
    paraphraseMinSimilarity: sim === "off" ? null : num("FACTCHECK_PARAPHRASE_MIN_SIMILARITY", DEFAULT_THRESHOLDS.paraphraseMinSimilarity ?? 0),
  };
}

export interface Decision {
  outcome: VerificationStatus;
  /** Regola che ha deciso: finisce in claim_check.reason e spiega l'esito al revisore. */
  reason: string;
}

/** Il caso si decide prima del giudice LLM (controlli falliti o pre-filtro netto)? */
export function decideBeforeJudge(s: ClaimSignals, th: FactcheckThresholds): Decision | null {
  if (!s.structural.ok) return { outcome: "rejected", reason: `structural:${s.structural.problem}` };
  if (!s.access.ok) return { outcome: "rejected", reason: "access" };
  if (s.noteSource) return { outcome: "in_review", reason: "note_source" };
  const tm = s.textMatch;
  if (s.prefilter && tm) {
    if (s.prefilter.yes >= th.prefilterConfirm && tm.literal && tm.numbersFound) {
      return { outcome: "machine_confirmed", reason: "prefilter_literal" };
    }
    if (s.prefilter.yes <= th.prefilterReject && !tm.literal && tm.coverage <= th.prefilterRejectMaxCoverage) {
      return { outcome: "rejected", reason: "prefilter_low" };
    }
  }
  return null;
}

/** Serve un secondo parere: confidenza bassa del primo giudice o valore numerico. */
export function needsSecondOpinion(s: ClaimSignals, th: FactcheckThresholds): boolean {
  if (!s.judge) return false;
  return s.judge.confidence < th.secondOpinionBelow || !!s.textMatch?.numeric;
}

/**
 * Decision model: trasforma i segnali in un esito secondo la tabella dell'architettura.
 *
 * | Segnali                                                         | Esito             |
 * | controlli strutturali o di accesso falliti                      | rifiutata         |
 * | match letterale esatto e giudice "supportata"                   | confermata        |
 * | parafrasi, giudice "supportata" con confidenza alta, secondo    | confermata        |
 * |   parere concorde (quando richiesto)                            |                   |
 * | giudice "parzialmente", pareri discordi, numero non letterale   | in revisione      |
 * | giudice "contraddetta" o "non trovata"                          | rifiutata         |
 */
export function decideClaim(s: ClaimSignals, th: FactcheckThresholds = DEFAULT_THRESHOLDS): Decision {
  const early = decideBeforeJudge(s, th);
  if (early) return early;
  const j = s.judge;
  if (!j) return { outcome: "in_review", reason: "no_judge" };
  const second = s.secondOpinion;
  const tm = s.textMatch;

  if (j.verdict === "contradicted" || j.verdict === "not_found") {
    if (second?.verdict === "supported") return { outcome: "in_review", reason: "discordant" };
    return { outcome: "rejected", reason: `judge_${j.verdict}` };
  }
  if (j.verdict === "partially_supported") return { outcome: "in_review", reason: "judge_partial" };

  // giudice: supportata
  if (second && second.verdict !== "supported") return { outcome: "in_review", reason: "discordant" };
  if (tm?.numeric && !tm.numbersFound) return { outcome: "in_review", reason: "numeric_not_literal" };
  if (!j.evidenceFound) return { outcome: "in_review", reason: "evidence_not_in_source" };
  if (needsSecondOpinion(s, th) && !second) return { outcome: "in_review", reason: "second_opinion_missing" };
  if (tm?.literal) return { outcome: "machine_confirmed", reason: "literal_supported" };
  const similarityOk = th.paraphraseMinSimilarity === null || tm?.similarity == null || tm.similarity >= th.paraphraseMinSimilarity;
  if (j.confidence >= th.judgeConfirm && similarityOk) return { outcome: "machine_confirmed", reason: "paraphrase_supported" };
  return { outcome: "in_review", reason: similarityOk ? "low_confidence" : "low_similarity" };
}

/**
 * Decisione con soglie diverse da quelle usate per raccogliere i segnali, come se la verifica fosse girata con
 * `th`: toglie il giudice se il pre-filtro avrebbe deciso prima, e il secondo parere se non sarebbe stato
 * chiesto. I segnali devono essere stati raccolti chiamando sempre giudice e secondo parere (collectAll).
 */
export function replayDecision(full: ClaimSignals, th: FactcheckThresholds): { decision: Decision; usedJudge: boolean; usedSecondOpinion: boolean } {
  const s: ClaimSignals = { ...full };
  if (decideBeforeJudge(s, th)) {
    delete s.judge;
    delete s.secondOpinion;
  } else if (!needsSecondOpinion(s, th)) {
    delete s.secondOpinion;
  }
  return { decision: decideClaim(s, th), usedJudge: !!s.judge, usedSecondOpinion: !!s.secondOpinion };
}
