import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import {
  calibrateFactcheck,
  calibrateRouting,
  thresholdsFromEnv,
  thresholdsToEnv,
  type ClaimSignals,
  type FactcheckScore,
  type LabeledCitation,
  type LabeledRouting,
} from "@sb/answering";
import type { EvalRun } from "./run.ts";

/**
 * Taratura delle soglie sui risultati di una suite di valutazione, senza richiamare i modelli.
 *
 *   pnpm --filter @sb/worker calibrate -- --run ../../evals/results/attuale.json --out ../../evals/results/taratura.json
 *
 * Il set "Giudice citazioni" della suite raccoglie tutti i segnali (pre-filtro, giudice, secondo parere) per
 * ogni citazione etichettata; qui si riprovano tutte le combinazioni di soglie e si propone quella con meno
 * citazioni false accettate (mai più delle soglie attuali), poi meno vere rifiutate, meno revisioni umane e
 * meno chiamate ai modelli. Le soglie attuali si leggono da FACTCHECK_* e ROUTING_SYNTHESIS_THRESHOLD.
 */
const { values } = parseArgs({
  options: {
    run: { type: "string" },
    out: { type: "string" },
    "min-cases": { type: "string", default: "100" },
  },
});
if (!values.run) throw new Error("--run <risultati della suite> obbligatorio");

const run = JSON.parse(await readFile(values.run, "utf8")) as EvalRun;
const citations = ((run.cases.citations ?? []) as Array<{ id: string; label: LabeledCitation["label"]; signals?: ClaimSignals }>).filter(
  (c): c is LabeledCitation => !!c.signals,
);
if (!citations.length) {
  throw new Error("nessun segnale nel set Giudice citazioni: rieseguire la suite con questa versione (pnpm eval)");
}
const current = thresholdsFromEnv();
const fc = calibrateFactcheck(citations, current, { minCases: Number(values["min-cases"]) });

const routingCases = (run.cases.routing ?? []) as LabeledRouting[];
const currentRouting = Number(process.env.ROUTING_SYNTHESIS_THRESHOLD ?? 0.5);
const routing = routingCases.length ? calibrateRouting(routingCases, currentRouting) : null;

const fmt = (s: FactcheckScore) =>
  `false accettate ${s.falseAccepted}, vere rifiutate ${s.trueRejected}, in revisione ${s.inReview}/${s.cases}, ` +
  `giudice ${s.judgeCalls}, secondo parere ${s.secondOpinions}, vere confermate ${Math.round(s.trueConfirmedRate * 100)}%`;

console.log(`Taratura su ${values.run} (${run.label}, ${citations.length} citazioni, ${fc.combinations} combinazioni provate)\n`);
console.log(`Fact checking, soglie attuali:      ${fmt(fc.current.score)}`);
console.log(`Fact checking, soglie consigliate:  ${fmt(fc.recommended.score)}`);
console.log(`\n${thresholdsToEnv(fc.recommended.thresholds)}\n`);
if (routing) {
  console.log(`Smistamento: ${routing.cases} domande, regole di riserva corrette al ${Math.round(routing.rules.accuracy * 100)}%`);
  if (routing.current && routing.recommended) {
    console.log(
      `  soglia attuale ${routing.current.threshold}: corrette ${Math.round(routing.current.accuracy * 100)}%, sintesi al modello economico ${routing.current.synthesisToFast}, semplici al modello capace ${routing.current.simpleToCapable}`,
    );
    console.log(
      `  soglia consigliata ${routing.recommended.threshold}: corrette ${Math.round(routing.recommended.accuracy * 100)}%, sintesi al modello economico ${routing.recommended.synthesisToFast}, semplici al modello capace ${routing.recommended.simpleToCapable}`,
    );
    console.log(`\nROUTING_SYNTHESIS_THRESHOLD=${routing.recommended.threshold}\n`);
  }
}
for (const w of [...fc.warnings, ...(routing?.warnings ?? [])]) console.log(`attenzione: ${w}`);

if (values.out) {
  await mkdir(dirname(values.out), { recursive: true });
  await writeFile(
    values.out,
    JSON.stringify({ source: values.run, label: run.label, createdAt: new Date().toISOString(), factcheck: fc, routing }, null, 2) + "\n",
  );
  console.log(`\nrisultato salvato in ${values.out}`);
}
