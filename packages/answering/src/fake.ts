import { fakeIndexingResponder } from "@sb/indexing";
import type { DecisionAnswer, FakeDecisionResponder, FakeJsonResponder } from "@sb/models";
import { routeByRules } from "./routing.ts";
import { containsNormalized, contentTokens, numbersFoundIn, splitSentences, tokenCoverage } from "./text.ts";

/**
 * Risposte deterministiche per il fornitore finto: risposte in chat, giudice delle citazioni, giudice della
 * suite di valutazione e modello decisionale. Usano solo il match testuale, quindi servono a provare il flusso
 * (sviluppo senza chiavi, test, suite di valutazione in CI), non a misurare la qualità.
 */

const tag = (prompt: string, name: string) => prompt.match(new RegExp(`<${name}[^>]*>\\n?([\\s\\S]*?)\\n?</${name}>`))?.[1] ?? "";

const bestSentence = (text: string, query: string) =>
  splitSentences(text.replace(/\n+/g, " "))
    .map((s) => ({ s, c: tokenCoverage(query, s) }))
    .sort((a, b) => b.c - a.c)[0]?.s ?? "";

function fakeAnswer(prompt: string) {
  const question = tag(prompt, "domanda");
  const qTokens = new Set(contentTokens(question));
  const passages = [...prompt.matchAll(/<passaggio id="(P\d+)"[^>]*>\n([\s\S]*?)\n<\/passaggio>/g)].map((m) => ({ id: m[1]!, text: m[2]! }));
  const scored = passages
    .map((p) => {
      const tokens = new Set(contentTokens(p.text));
      const shared = [...qTokens].filter((t) => tokens.has(t)).length;
      return { ...p, shared, coverage: qTokens.size ? shared / qTokens.size : 0 };
    })
    .sort((a, b) => b.shared - a.shared);
  const best = scored[0];
  if (!best || best.shared < 2 || best.coverage < 0.6) {
    return { found: false, answer: "I passaggi non contengono la risposta." };
  }
  const sentence = bestSentence(best.text, question).replace(/\s*$/, "");
  return { found: true, answer: `${sentence} [^${best.id}]` };
}

function fakeJudge(prompt: string, strict: boolean) {
  const claim = tag(prompt, "affermazione");
  const passage = tag(prompt, "passaggio");
  const coverage = tokenCoverage(claim, passage);
  const nums = numbersFoundIn(claim, passage);
  const evidence = bestSentence(passage, claim);
  if (nums.numeric && !nums.found) {
    return { verdict: "contradicted", confidence: 0.85, evidence, reasoning: `numeri non presenti: ${nums.missing.join(", ")}` };
  }
  if (containsNormalized(passage, claim) || coverage >= 0.85) {
    return { verdict: "supported", confidence: strict ? 0.9 : 0.92, evidence, reasoning: "il passaggio lo afferma" };
  }
  if (coverage >= 0.5) return { verdict: "partially_supported", confidence: 0.7, evidence, reasoning: "sostenuta in parte" };
  return { verdict: "not_found", confidence: 0.8, evidence: "", reasoning: "il passaggio non ne parla" };
}

function fakeEvalJudge(prompt: string) {
  if (prompt.includes("<riferimento>")) {
    const reference = tag(prompt, "riferimento");
    const answer = tag(prompt, "risposta");
    const score = tokenCoverage(reference, answer);
    const nums = numbersFoundIn(reference, answer);
    const correct = score >= 0.5 && nums.found;
    return { correct, score: Math.round(score * 100) / 100, reason: correct ? "riporta i fatti del riferimento" : "mancano fatti del riferimento" };
  }
  const text = tag(prompt, "riassunto");
  const points = [...prompt.matchAll(/<punto indice="(\d+)">([\s\S]*?)<\/punto>/g)];
  return {
    covered: points.filter((m) => tokenCoverage(m[2]!, text) >= 0.6 && numbersFoundIn(m[2]!, text).found).map((m) => Number(m[1])),
    unsupported: [],
  };
}

export const fakeAnsweringResponder: FakeJsonResponder = (task, req) => {
  switch (task) {
    case "chat_answer":
    case "chat_answer_fast":
      return fakeAnswer(req.prompt);
    case "citation_judge":
      return fakeJudge(req.prompt, false);
    case "citation_second_opinion":
      return fakeJudge(req.prompt, true);
    case "eval_judge":
      return fakeEvalJudge(req.prompt);
    default:
      return fakeIndexingResponder(task, req);
  }
};

export const fakeDecider: FakeDecisionResponder = (task, req): Record<string, DecisionAnswer> => {
  const state = typeof req.state === "string" ? { testo: req.state } : (req.state as Record<string, unknown>);
  if (task === "citation_prefilter") {
    const claim = String(state.affermazione ?? "");
    const passage = String(state.passaggio ?? "");
    const coverage = tokenCoverage(claim, passage);
    const nums = numbersFoundIn(claim, passage);
    const yes = containsNormalized(passage, claim) && nums.found ? 0.99 : coverage < 0.2 ? 0.01 : nums.found ? 0.5 + coverage / 3 : 0.1;
    return { sostenuta: { type: "noul", yes } };
  }
  const rules = routeByRules(String(state.domanda ?? ""));
  const p = rules.tier === "capable" ? 0.8 : 0.2;
  return { tipo: { type: "choice", choice: p >= 0.5 ? "sintesi" : "semplice", confidence: Math.max(p, 1 - p), probabilities: { sintesi: p, semplice: 1 - p } } };
};
