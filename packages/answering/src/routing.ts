import type { CallContext, DecisionQuestion, ModelGateway } from "@sb/models";
import { normalizeText } from "./text.ts";

export type AnswerTier = "fast" | "capable";

export interface RoutingDecision {
  tier: AnswerTier;
  task: "chat_answer_fast" | "chat_answer";
  /** Chi ha deciso: il modello decisionale o le regole di riserva. */
  by: "decision_model" | "rules";
  /** Probabilità che serva un modello capace di sintesi, se l'ha calcolata il modello decisionale. */
  synthesisProbability?: number;
  reason: string;
}

export const ROUTING_QUESTION: DecisionQuestion = {
  type: "choice",
  instructions: "Che tipo di risposta richiede la domanda dell'utente, dati i passaggi trovati?",
  criteria: {
    semplice: "Un fatto puntuale che si trova in un solo passaggio: una cifra, una data, un nome, una regola, una definizione.",
    sintesi: "Confrontare, riassumere, spiegare o combinare informazioni da più passaggi o documenti.",
  },
};

const SYNTHESIS_WORDS =
  /\b(confront\w*|differenz\w*|rispetto a|riassum\w*|sintesi|sintetizz\w*|panoramica|analizz\w*|perche|vantagg\w*|svantagg\w*|pro e contro|spiega\w*|elenca tutt\w*|tutti i|tutte le|quali sono|come mai|evoluzion\w*|cambiat\w* nel tempo)\b/;

/**
 * Regole di riserva quando il modello decisionale non è configurato o non risponde: domande lunghe, con più
 * domande dentro o con parole da sintesi vanno al modello capace. Il numero di documenti trovati non conta:
 * la ricerca restituisce sempre più passaggi, anche per una domanda puntuale.
 */
export function routeByRules(question: string): RoutingDecision {
  const q = normalizeText(question);
  const capable = (reason: string): RoutingDecision => ({ tier: "capable", task: "chat_answer", by: "rules", reason });
  if (q.length > 220) return capable("long_question");
  if ((question.match(/\?/g) ?? []).length > 1) return capable("multiple_questions");
  if (SYNTHESIS_WORDS.test(q)) return capable("synthesis_keywords");
  return { tier: "fast", task: "chat_answer_fast", by: "rules", reason: "simple" };
}

/**
 * Smistamento delle domande: un modello decisionale (es. Jev) dice se la domanda chiede un fatto puntuale
 * (modello economico) o una sintesi (modello capace), con una probabilità calibrata. Senza modello decisionale,
 * o se fallisce, decidono le regole.
 */
export async function routeQuestion(
  gw: ModelGateway,
  ctx: CallContext,
  input: { question: string; passages: ReadonlyArray<{ documentName: string; headingPath: readonly string[] }> },
  options: { synthesisThreshold?: number } = {},
): Promise<RoutingDecision> {
  if (!(await gw.enabled(ctx.orgId, "query_routing"))) return routeByRules(input.question);
  try {
    const answers = await gw.decide(ctx, "query_routing", {
      state: {
        domanda: input.question,
        passaggi_trovati: input.passages.slice(0, 8).map((p) => [p.documentName, ...p.headingPath].join(" > ")),
      },
      questions: { tipo: ROUTING_QUESTION },
    });
    const a = answers.tipo!;
    const p = a.type === "choice" ? (a.probabilities.sintesi ?? (a.choice === "sintesi" ? a.confidence : 1 - a.confidence)) : 0;
    const threshold = options.synthesisThreshold ?? 0.5;
    return p >= threshold
      ? { tier: "capable", task: "chat_answer", by: "decision_model", synthesisProbability: p, reason: "synthesis" }
      : { tier: "fast", task: "chat_answer_fast", by: "decision_model", synthesisProbability: p, reason: "simple" };
  } catch (e) {
    console.warn("smistamento: modello decisionale non disponibile, uso le regole", e instanceof Error ? e.message : e);
    return { ...routeByRules(input.question), reason: "decision_model_failed" };
  }
}
