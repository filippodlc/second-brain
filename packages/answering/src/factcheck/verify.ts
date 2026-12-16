import {
  loadConceptForVerification,
  saveClaimChecks,
  withOrg,
  type ClaimCheckInput,
  type ConceptForVerification,
  type Db,
  type VerificationSummary,
} from "@sb/db";
import { mapConcurrent, type CallContext, type ModelGateway } from "@sb/models";
import { containsNormalized, cosine, numbersFoundIn, quotedSpans, tokenCoverage } from "../text.ts";
import { extractClaims } from "./claims.ts";
import { FACTCHECK_PROMPT_VERSION, judgeClaim, prefilterClaim } from "./judge.ts";
import {
  decideBeforeJudge,
  decideClaim,
  DEFAULT_THRESHOLDS,
  needsSecondOpinion,
  replayDecision,
  type ClaimSignals,
  type Decision,
  type FactcheckThresholds,
} from "./policy.ts";

export const FACTCHECK_CHECKER = `second-brain-factcheck/${FACTCHECK_PROMPT_VERSION}`;

export interface FactcheckDeps {
  db: Db;
  gateway: ModelGateway;
  thresholds?: FactcheckThresholds;
  /** Chiamate parallele ai modelli all'interno di una verifica. */
  concurrency?: number;
}

export type VerifyConceptResult =
  | { status: "missing" }
  | { status: "superseded" }
  | { status: "done"; version: number; uncited: number; summary: VerificationSummary };

type Source = ConceptForVerification["sources"][number];

/** Controlli deterministici: struttura, accesso, match testuale. */
export function deterministicSignals(
  concept: Pick<ConceptForVerification, "spaceId" | "spaceReaders">,
  claim: string,
  source: Source | undefined,
): ClaimSignals {
  if (!source) return { structural: { ok: false, problem: "unknown_source" }, access: { ok: true }, noteSource: false };
  if (source.kind === "note") return { structural: { ok: true }, access: { ok: true }, noteSource: true };
  const d = source.document;
  if (!d) return { structural: { ok: false, problem: "document_missing" }, access: { ok: true }, noteSource: false };
  if (d.contentHash !== source.documentHash) {
    return { structural: { ok: false, problem: "hash_changed" }, access: { ok: true }, noteSource: false };
  }
  if (!source.passage) return { structural: { ok: false, problem: "passage_missing" }, access: { ok: true }, noteSource: false };

  // una fonte di un altro space va bene solo se chi legge lo space del concept legge anche la fonte
  const readers = new Set(d.readers);
  const access = d.spaceId === concept.spaceId || concept.spaceReaders.every((u) => readers.has(u));

  const passage = source.passage.text;
  const quotes = [...(source.locator.quote ? [source.locator.quote] : []), ...quotedSpans(claim)];
  const literal = quotes.length > 0 ? quotes.every((q) => containsNormalized(passage, q)) : containsNormalized(passage, claim);
  const nums = numbersFoundIn(claim, passage);
  return {
    structural: { ok: true },
    access: { ok: access },
    noteSource: false,
    textMatch: {
      literal,
      coverage: Math.round(tokenCoverage(claim, passage) * 1000) / 1000,
      similarity: null,
      numeric: nums.numeric,
      numbersFound: nums.found,
      missingNumbers: nums.missing,
    },
  };
}

/**
 * Fact checking di un concept (versione corrente), per ogni coppia affermazione-fonte:
 * controlli strutturali e di accesso, match testuale e similarità tra embedding, pre-filtro con il modello
 * decisionale (se configurato), giudice LLM, secondo parere quando serve, poi il decision model decide l'esito.
 */
export async function verifyConcept(
  deps: FactcheckDeps,
  input: { orgId: string; conceptId: string },
): Promise<VerifyConceptResult> {
  const { db, gateway } = deps;
  const th = deps.thresholds ?? DEFAULT_THRESHOLDS;
  const concurrency = deps.concurrency ?? 4;
  const concept = await withOrg(db, input.orgId, (tx) => loadConceptForVerification(tx, input.conceptId));
  if (!concept) return { status: "missing" };
  const ctx: CallContext = { orgId: input.orgId, subject: `concept:${concept.conceptId}@${concept.version}` };

  const { claims, uncited } = extractClaims(concept.body);
  const sourcesByKey = new Map(concept.sources.map((s) => [s.sourceKey, s]));
  const pairs = claims.flatMap((c) =>
    c.sourceKeys.map((key) => {
      const source = sourcesByKey.get(key);
      return { claim: c, key, source, signals: deterministicSignals(concept, c.text, source) };
    }),
  );

  // similarità tra embedding (affermazione e passaggio), in una sola chiamata; senza embedding si prosegue
  const measurable = pairs.filter((p) => p.signals.textMatch && p.source?.passage);
  if (measurable.length) {
    try {
      const texts = [...new Set(measurable.flatMap((p) => [p.claim.text, p.source!.passage!.text]))];
      const { vectors } = await gateway.embed(ctx, texts);
      const vec = new Map(texts.map((t, i) => [t, vectors[i]!]));
      for (const p of measurable) {
        p.signals.textMatch!.similarity = Math.round(cosine(vec.get(p.claim.text)!, vec.get(p.source!.passage!.text)!) * 1000) / 1000;
      }
    } catch (e) {
      console.warn("fact checking: embedding non disponibili, similarità non calcolata", e instanceof Error ? e.message : e);
    }
  }

  const prefilterOn = await gateway.enabled(input.orgId, "citation_prefilter");
  const checks = await mapConcurrent(pairs, concurrency, async (p): Promise<ClaimCheckInput> => {
    const { decision, evidence } = await assessCitation(gateway, ctx, th, prefilterOn, p.claim.text, p.source, p.signals);
    return {
      claimIndex: p.claim.index,
      claim: p.claim.text,
      sourceKey: p.key,
      outcome: decision.outcome,
      reason: decision.reason,
      signals: p.signals as unknown as Record<string, unknown>,
      evidence,
    };
  });

  const saved = await withOrg(db, input.orgId, (tx) =>
    saveClaimChecks(tx, { conceptId: concept.conceptId, version: concept.version, checkedBy: FACTCHECK_CHECKER, checks }),
  );
  if (saved.superseded) return { status: "superseded" };
  return { status: "done", version: concept.version, uncited: uncited.length, summary: saved.summary };
}

/**
 * Segnali dei modelli e decisione per una coppia affermazione-fonte già passata dai controlli deterministici:
 * pre-filtro (se attivo), giudice LLM se il pre-filtro non basta, secondo parere quando serve.
 * Modifica `signals` aggiungendo i segnali raccolti.
 *
 * Con `collectAll` chiama sempre giudice e secondo parere, anche quando le soglie non li richiedono, e decide
 * con replayDecision: serve alla taratura, che poi riprova offline qualsiasi combinazione di soglie sugli
 * stessi segnali senza richiamare i modelli.
 */
export async function assessCitation(
  gateway: ModelGateway,
  ctx: CallContext,
  th: FactcheckThresholds,
  prefilterOn: boolean,
  claim: string,
  source: Source | undefined,
  signals: ClaimSignals,
  options: { collectAll?: boolean } = {},
): Promise<{ decision: Decision; evidence: string | null }> {
  const s = signals;
  const all = !!options.collectAll;
  let evidence: string | null = null;
  const passage = source?.passage;
  const ready = s.structural.ok && s.access.ok && !s.noteSource && passage;
  if (ready && prefilterOn) {
    try {
      s.prefilter = await prefilterClaim(gateway, ctx, { claim, passage: passage.text });
    } catch (e) {
      // il pre-filtro è un'ottimizzazione: se fallisce decide il giudice LLM
      console.warn("fact checking: pre-filtro non disponibile", e instanceof Error ? e.message : e);
    }
  }
  if (ready && (all || !decideBeforeJudge(s, th))) {
    const judgeInput = { claim, passage: passage.text, before: passage.before, after: passage.after, documentName: source?.document?.name };
    const j = await judgeClaim(gateway, ctx, "citation_judge", judgeInput);
    s.judge = { verdict: j.verdict, confidence: j.confidence, evidenceFound: j.evidenceFound, model: j.model };
    evidence = j.evidence || null;
    if (all || needsSecondOpinion(s, th)) {
      const second = await judgeClaim(gateway, ctx, "citation_second_opinion", judgeInput);
      s.secondOpinion = { verdict: second.verdict, confidence: second.confidence, evidenceFound: second.evidenceFound, model: second.model };
    }
  }
  return { decision: all ? replayDecision(s, th).decision : decideClaim(s, th), evidence };
}

/**
 * Verifica di una citazione isolata (affermazione e passaggio), senza database: stessa pipeline di
 * verifyConcept con fonte nello stesso space. La usa la suite di valutazione del giudice citazioni.
 */
export async function checkCitation(
  gateway: ModelGateway,
  ctx: CallContext,
  input: { claim: string; passage: string; before?: string; after?: string; quote?: string; documentName?: string },
  th: FactcheckThresholds = DEFAULT_THRESHOLDS,
  options: { collectAll?: boolean } = {},
): Promise<{ decision: Decision; signals: ClaimSignals; evidence: string | null }> {
  const source: Source = {
    sourceKey: "s1",
    kind: "document",
    locator: input.quote ? { quote: input.quote } : {},
    documentHash: "h",
    noteText: null,
    document: { id: "d", name: input.documentName ?? "documento", spaceId: "s", contentHash: "h", status: "ready", readers: [] },
    passage: { chunkId: "c", text: input.passage, before: input.before ?? "", after: input.after ?? "" },
  };
  const signals = deterministicSignals({ spaceId: "s", spaceReaders: [] }, input.claim, source);
  try {
    const { vectors } = await gateway.embed(ctx, [input.claim, input.passage]);
    signals.textMatch!.similarity = Math.round(cosine(vectors[0]!, vectors[1]!) * 1000) / 1000;
  } catch {
    // senza embedding la similarità resta null
  }
  const prefilterOn = await gateway.enabled(ctx.orgId, "citation_prefilter");
  const { decision, evidence } = await assessCitation(gateway, ctx, th, prefilterOn, input.claim, source, signals, options);
  return { decision, signals, evidence };
}
