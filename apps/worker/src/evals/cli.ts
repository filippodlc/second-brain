import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { createGateway, thresholdsFromEnv } from "@sb/answering";
import { createDb } from "@sb/db";
import { compareRuns, formatComparison, gatesSchema } from "./compare.ts";
import { runEvalSuite, type EvalRun } from "./run.ts";
import { loadSuite } from "./suite.ts";

/**
 * Suite di valutazione per il cambio modello.
 *
 *   pnpm --filter @sb/worker eval -- --suite ../../evals/suite.json --out ../../evals/results/attuale.json
 *   MODEL_ROUTES='{"chat_answer":{...}}' pnpm --filter @sb/worker eval -- \
 *     --suite ../../evals/suite.json --baseline ../../evals/results/attuale.json --out ../../evals/results/candidato.json
 *
 * Usa APP_DATABASE_URL (ruolo applicativo) e le stesse variabili dei modelli del worker; il candidato si
 * descrive con MODEL_ROUTES. Ogni esecuzione crea una nuova organizzazione di prova: meglio un database
 * dedicato alla valutazione. Esce con codice 1 se una soglia di evals/gates.json non è rispettata.
 */
const { values } = parseArgs({
  options: {
    suite: { type: "string", default: "../../evals/suite.json" },
    gates: { type: "string", default: "../../evals/gates.json" },
    baseline: { type: "string" },
    out: { type: "string" },
    label: { type: "string" },
    k: { type: "string", default: "6" },
  },
});

const url = process.env.APP_DATABASE_URL;
if (!url) throw new Error("APP_DATABASE_URL non impostata");
const { db, pool } = createDb(url);
try {
  const loaded = await loadSuite(values.suite!);
  const gateway = createGateway(db);
  const run = await runEvalSuite(db, gateway, loaded, {
    k: Number(values.k),
    label: values.label,
    thresholds: thresholdsFromEnv(),
    synthesisThreshold: process.env.ROUTING_SYNTHESIS_THRESHOLD ? Number(process.env.ROUTING_SYNTHESIS_THRESHOLD) : undefined,
  });
  if (values.out) {
    await mkdir(dirname(values.out), { recursive: true });
    await writeFile(values.out, JSON.stringify(run, null, 2) + "\n");
    console.log(`risultati salvati in ${values.out}`);
  }
  console.log(JSON.stringify({ routes: run.routes, metrics: run.metrics }, null, 2));

  const gates = gatesSchema.parse(JSON.parse(await readFile(values.gates!, "utf8")));
  const baseline = values.baseline ? (JSON.parse(await readFile(values.baseline, "utf8")) as EvalRun) : null;
  const cmp = compareRuns(run.metrics, baseline?.metrics ?? null, gates);
  console.log(`\nsoglie${baseline ? ` rispetto a ${values.baseline}` : " (senza baseline: solo le assolute)"}:\n${formatComparison(cmp.results)}`);
  console.log(cmp.passed ? "\nesito: PASSA" : "\nesito: NON PASSA");
  process.exitCode = cmp.passed ? 0 : 1;
} finally {
  await pool.end();
}
