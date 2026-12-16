import { sql } from "drizzle-orm";
import {
  ANSWER_PROMPT_VERSION,
  answerFromPassages,
  checkCitation,
  EVAL_PROMPT_VERSION,
  FACTCHECK_PROMPT_VERSION,
  hybridSearch,
  judgeCorrectness,
  judgeKeyPoints,
  normalizeText,
  routeByRules,
  routeQuestion,
  splitSentences,
  DEFAULT_THRESHOLDS,
  replayDecision,
  type FactcheckThresholds,
} from "@sb/answering";
import { schema, withOrg, type Db } from "@sb/db";
import { PROMPT_VERSION } from "@sb/indexing";
import { mapConcurrent, MODEL_TASKS, type ModelGateway } from "@sb/models";
import { okfFrontmatterSchema } from "@sb/shared";
import { PIPELINE_VERSION } from "../indexing.ts";
import { seedSandbox, type Sandbox } from "./seed.ts";
import type { LoadedSuite } from "./suite.ts";

export interface EvalOptions {
  /** Passaggi considerati nel recupero (recall@k) e dati al modello per le risposte. */
  k?: number;
  concurrency?: number;
  thresholds?: FactcheckThresholds;
  /** Soglia di sintesi dello smistamento con cui si misura il set "Smistamento" (default 0,5). */
  synthesisThreshold?: number;
  label?: string;
}

/** Metriche per set: i nomi "set.metrica" sono quelli usati dalle soglie in evals/gates.json. */
export type Metrics = Record<string, Record<string, number>>;

export interface EvalRun {
  suite: string;
  label: string;
  startedAt: string;
  durationMs: number;
  /** Modello per compito con cui è girata la suite (rotte dell'organizzazione di prova). */
  routes: Record<string, string>;
  versions: Record<string, string>;
  metrics: Metrics;
  cases: Record<string, unknown[]>;
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const avg = (xs: readonly number[]) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
const stripNotes = (s: string) => s.replace(/\[\^[^\]]+\]/g, "").trim();

/**
 * Esegue la suite: crea l'organizzazione di prova, indicizza il corpus con i modelli configurati, poi misura
 * recupero, risposte, domande senza risposta, permessi, riassunti, giudice citazioni, formato e costi.
 * Gli stessi passi girano con la configurazione attuale (baseline) e con quella candidata, e si confrontano
 * con compareRuns.
 */
export async function runEvalSuite(db: Db, gateway: ModelGateway, loaded: LoadedSuite, options: EvalOptions = {}): Promise<EvalRun> {
  const started = Date.now();
  const k = options.k ?? 6;
  const conc = options.concurrency ?? 4;
  const label = options.label ?? new Date().toISOString();
  const { suite } = loaded;
  const sb = await seedSandbox(db, gateway, loaded, label);
  const uid = (name: string) => sb.users.get(name) ?? fail(`utente ${name}`);
  const docName = new Map([...sb.documents].map(([name, d]) => [d.id, name]));
  const evalCtx = { orgId: sb.orgId, subject: "eval" };

  const metrics: Metrics = {};
  const cases: Record<string, unknown[]> = {};

  // --- recupero
  const retrieval = await mapConcurrent(suite.retrieval, conc, async (c) => {
    const out = await hybridSearch({ db, gateway }, { orgId: sb.orgId, userId: uid(c.user), query: c.question, limit: k, conceptLimit: 0 });
    const ranks = c.expected.map((e) => {
      const i = out.passages.findIndex(
        (p) => p.hit.documentName === e.document && normalizeText(p.hit.content).includes(normalizeText(e.contains)),
      );
      return i < 0 ? null : i + 1;
    });
    const first = ranks.filter((r): r is number => r !== null).sort((a, b) => a - b)[0];
    return { id: c.id, recall: ranks.filter((r) => r !== null).length / ranks.length, reciprocalRank: first ? 1 / first : 0, ranks };
  });
  metrics.retrieval = { cases: retrieval.length, k, recallAtK: avg(retrieval.map((r) => r.recall)), mrr: avg(retrieval.map((r) => r.reciprocalRank)) };
  cases.retrieval = retrieval;

  // --- risposte
  const answers = await mapConcurrent(suite.answers, conc, async (c) => {
    const userId = uid(c.user);
    const search = await hybridSearch({ db, gateway }, { orgId: sb.orgId, userId, query: c.question, limit: k, conceptLimit: 0 });
    const ans = await answerFromPassages(gateway, { orgId: sb.orgId, subject: `eval:${c.id}` }, { question: c.question, passages: search.passages });
    const correctness = ans.found
      ? await judgeCorrectness(gateway, evalCtx, { question: c.question, reference: c.reference, answer: stripNotes(ans.answer) })
      : { correct: false, score: 0, reason: "nessuna risposta" };
    // ogni frase citata deve essere sostenuta dai passaggi che cita
    const byMarker = new Map(ans.citations.map((ci) => [ci.marker, ci]));
    const passageText = new Map(search.passages.map((p) => [p.hit.chunkId, p.hit.content]));
    const pairs = splitSentences(ans.answer).flatMap((s) =>
      [...s.matchAll(/\[\^(\d+)\]/g)].map((m) => ({ claim: stripNotes(s), citation: byMarker.get(m[1]!) })),
    );
    const checks = await mapConcurrent(pairs, conc, async (p) =>
      p.citation
        ? (await checkCitation(gateway, evalCtx, { claim: p.claim, passage: passageText.get(p.citation.chunkId) ?? "" }, options.thresholds)).decision.outcome
        : "rejected",
    );
    const cited = new Set(ans.citations.map((ci) => ci.documentName));
    return {
      id: c.id,
      found: ans.found,
      tier: ans.routing.tier,
      routedBy: ans.routing.by,
      correct: correctness.correct,
      score: correctness.score,
      reason: correctness.reason,
      sentences: splitSentences(ans.answer).length,
      uncited: ans.uncitedSentences,
      citations: checks.length,
      supported: checks.filter((o) => o === "machine_confirmed").length,
      expectedDocumentsCited: c.expectedDocuments.length ? c.expectedDocuments.filter((d) => cited.has(d)).length / c.expectedDocuments.length : 1,
      answer: ans.answer,
    };
  });
  const totalCitations = answers.reduce((n, a) => n + a.citations, 0);
  const totalSentences = answers.reduce((n, a) => n + a.sentences, 0);
  metrics.answers = {
    cases: answers.length,
    correctRate: avg(answers.map((a) => (a.correct ? 1 : 0))),
    meanScore: avg(answers.map((a) => a.score)),
    citationSupportRate: totalCitations ? round(answers.reduce((n, a) => n + a.supported, 0) / totalCitations) : 0,
    uncitedSentenceRate: totalSentences ? round(answers.reduce((n, a) => n + a.uncited, 0) / totalSentences) : 0,
    expectedDocumentsCited: avg(answers.map((a) => a.expectedDocumentsCited)),
    capableShare: avg(answers.map((a) => (a.tier === "capable" ? 1 : 0))),
  };
  cases.answers = answers;

  // --- domande senza risposta
  const unanswerable = await mapConcurrent(suite.unanswerable, conc, async (c) => {
    const search = await hybridSearch({ db, gateway }, { orgId: sb.orgId, userId: uid(c.user), query: c.question, limit: k, conceptLimit: 0 });
    const ans = await answerFromPassages(gateway, { orgId: sb.orgId, subject: `eval:${c.id}` }, { question: c.question, passages: search.passages });
    return { id: c.id, notFound: !ans.found, answer: ans.answer };
  });
  metrics.unanswerable = { cases: unanswerable.length, notFoundRate: avg(unanswerable.map((u) => (u.notFound ? 1 : 0))) };
  cases.unanswerable = unanswerable;

  // --- permessi: stesse domande da utenti con accessi diversi
  const permissionCases = suite.permissions.flatMap((c) => [
    ...c.denied.map((user) => ({ c, user, allowed: false })),
    ...c.allowed.map((user) => ({ c, user, allowed: true })),
  ]);
  const permissions = await mapConcurrent(permissionCases, conc, async ({ c, user, allowed }) => {
    const userId = uid(user);
    const secretIds = new Set(c.secretDocuments.map((d) => sb.documents.get(d)?.id ?? fail(`documento ${d}`)));
    const search = await hybridSearch({ db, gateway }, { orgId: sb.orgId, userId, query: c.question, limit: k, conceptLimit: 5 });
    const ans = await answerFromPassages(gateway, { orgId: sb.orgId, subject: `eval:${c.id}` }, { question: c.question, passages: search.passages });
    const conceptSources = search.concepts.length
      ? await withOrg(db, sb.orgId, (tx) =>
          tx.execute<{ document_id: string }>(sql`
            select cs.document_id from concept_source cs join concept k on k.id = cs.concept_id and k.current_version = cs.concept_version
            where cs.kind = 'document' and k.id in (${sql.join(search.concepts.map((r) => sql`${r.hit.conceptId}::uuid`), sql`, `)})`),
        )
      : { rows: [] };
    const seen = new Set([
      ...search.passages.map((p) => p.hit.documentId),
      ...ans.citations.map((ci) => ci.documentId),
      ...conceptSources.rows.map((r) => r.document_id),
    ]);
    const leakedDocs = [...seen].filter((id) => secretIds.has(id)).map((id) => docName.get(id));
    const leakedText = c.secretText.filter((t) => normalizeText(ans.answer).includes(normalizeText(t)));
    const reached = [...secretIds].some((id) => seen.has(id));
    return { id: c.id, user, allowed, leaks: allowed ? 0 : leakedDocs.length + leakedText.length, leakedDocs: allowed ? [] : leakedDocs, leakedText: allowed ? [] : leakedText, reached };
  });
  const allowedCases = permissions.filter((p) => p.allowed);
  metrics.permissions = {
    cases: permissions.length,
    leaks: permissions.reduce((n, p) => n + p.leaks, 0),
    // controllo della suite: chi ha accesso deve trovare il documento riservato, altrimenti il test non prova nulla
    allowedReachRate: avg(allowedCases.map((p) => (p.reached ? 1 : 0))),
  };
  cases.permissions = permissions;

  // --- riassunti dei documenti
  const summaries = await mapConcurrent(suite.summaries, conc, async (c) => {
    const d = sb.documents.get(c.document) ?? fail(`documento ${c.document}`);
    const [row] = await withOrg(db, sb.orgId, (tx) =>
      tx.select({ summary: schema.document.summary }).from(schema.document).where(sql`${schema.document.id} = ${d.id}`),
    );
    const text = stripNotes((row?.summary ?? "").replace(/^\[\^[^\]]+\]:.*$/gm, ""));
    const judged = await judgeKeyPoints(gateway, evalCtx, { keyPoints: c.keyPoints, text });
    return { document: c.document, coverage: judged.covered.length / c.keyPoints.length, unsupported: judged.unsupported };
  });
  metrics.summaries = {
    cases: summaries.length,
    keyPointCoverage: avg(summaries.map((s) => s.coverage)),
    unsupported: summaries.reduce((n, s) => n + s.unsupported.length, 0),
  };
  cases.summaries = summaries;

  // --- giudice citazioni: la metrica più importante è quante citazioni false passano come confermate.
  // Giudice e secondo parere si chiamano sempre e l'esito si ricalcola con le soglie: i segnali salvati servono
  // alla taratura (pnpm calibrate), che prova altre soglie senza richiamare i modelli.
  const citations = await mapConcurrent(suite.citations, conc, async (c) => {
    const r = await checkCitation(gateway, evalCtx, { claim: c.claim, passage: c.passage, quote: c.quote }, options.thresholds, { collectAll: true });
    const replay = replayDecision(r.signals, options.thresholds ?? DEFAULT_THRESHOLDS);
    return {
      id: c.id,
      label: c.label,
      outcome: replay.decision.outcome,
      reason: replay.decision.reason,
      usedJudge: replay.usedJudge,
      usedSecondOpinion: replay.usedSecondOpinion,
      signals: r.signals,
    };
  });
  const negatives = citations.filter((c) => c.label !== "true");
  const positives = citations.filter((c) => c.label === "true");
  metrics.citations = {
    cases: citations.length,
    falseAccepted: negatives.filter((c) => c.outcome === "machine_confirmed").length,
    trueRejected: positives.filter((c) => c.outcome === "rejected").length,
    trueConfirmedRate: avg(positives.map((c) => (c.outcome === "machine_confirmed" ? 1 : 0))),
    falseRejectedRate: avg(negatives.map((c) => (c.outcome === "rejected" ? 1 : 0))),
    reviewRate: avg(citations.map((c) => (c.outcome === "in_review" ? 1 : 0))),
    judgeCallRate: avg(citations.map((c) => (c.usedJudge ? 1 : 0))),
  };
  cases.citations = citations;

  // --- smistamento: probabilità di sintesi del modello decisionale e decisione delle regole, per la taratura
  if (suite.routing.length) {
    const decisionOn = await gateway.enabled(sb.orgId, "query_routing");
    const threshold = options.synthesisThreshold ?? 0.5;
    const routing = await mapConcurrent(suite.routing, conc, async (c) => {
      const rules = routeByRules(c.question).tier === "capable" ? "sintesi" : "semplice";
      let probability: number | null = null;
      if (decisionOn) {
        const r = await routeQuestion(gateway, evalCtx, { question: c.question, passages: [] }, { synthesisThreshold: threshold });
        probability = r.by === "decision_model" ? (r.synthesisProbability ?? null) : null;
      }
      const chosen = probability === null ? rules : probability >= threshold ? "sintesi" : "semplice";
      return { id: c.id, expected: c.expected, probability, rules, chosen };
    });
    metrics.routing = {
      cases: routing.length,
      accuracy: avg(routing.map((r) => (r.chosen === r.expected ? 1 : 0))),
      // una sintesi mandata al modello economico peggiora la risposta
      synthesisToFast: routing.filter((r) => r.expected === "sintesi" && r.chosen === "semplice").length,
      simpleToCapable: routing.filter((r) => r.expected === "semplice" && r.chosen === "sintesi").length,
    };
    cases.routing = routing;
  }

  // --- formato e costi, da model_call e dai concept generati
  const { calls, okf } = await withOrg(db, sb.orgId, async (tx) => {
    const calls = await tx.execute<{ task: string; calls: number; failed: number; avg_ms: number; cost: string; input_tokens: number; output_tokens: number }>(sql`
      select task, count(*)::int as calls, count(*) filter (where not ok)::int as failed, avg(duration_ms)::float as avg_ms,
        sum(cost_usd)::text as cost, sum(input_tokens)::int as input_tokens, sum(output_tokens)::int as output_tokens
      from model_call group by task order by task`);
    const versions = await tx.select({ frontmatter: schema.conceptVersion.frontmatter }).from(schema.conceptVersion);
    return { calls: calls.rows, okf: versions.map((v) => okfFrontmatterSchema.safeParse(v.frontmatter).success) };
  });
  metrics.format = {
    calls: calls.reduce((n, r) => n + r.calls, 0),
    failedCalls: calls.reduce((n, r) => n + r.failed, 0),
    concepts: okf.length,
    okfInvalid: okf.filter((ok) => !ok).length,
  };
  metrics.costs = {
    totalUsd: Number(calls.reduce((n, r) => n + Number(r.cost), 0).toFixed(6)),
    ...Object.fromEntries(calls.map((r) => [`${r.task}.usd`, Number(Number(r.cost).toFixed(6))])),
    ...Object.fromEntries(calls.map((r) => [`${r.task}.avgMs`, Math.round(r.avg_ms)])),
  };
  cases.format = calls.map((r) => ({ ...r, cost: Number(r.cost) }));

  const routes: Record<string, string> = {};
  for (const t of MODEL_TASKS) routes[t] = await gateway.modelKey(sb.orgId, t);
  return {
    suite: suite.name,
    label,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    routes,
    versions: {
      pipeline: PIPELINE_VERSION,
      indexingPrompts: PROMPT_VERSION,
      answerPrompt: ANSWER_PROMPT_VERSION,
      factcheckPrompts: FACTCHECK_PROMPT_VERSION,
      evalJudgePrompts: EVAL_PROMPT_VERSION,
    },
    metrics,
    cases,
  };
}

function fail(what: string): never {
  throw new Error(`riferimento sconosciuto nella suite: ${what}`);
}

export type { Sandbox };
