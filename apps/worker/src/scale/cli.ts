import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { createGateway, thresholdsFromEnv } from "@sb/answering";
import { createDb, ensureEmbeddingIndex } from "@sb/db";
import { splitOptionsFromEnv } from "../split.ts";
import { corpusFromDirectory, syntheticCorpus } from "./corpus.ts";
import { formatScaleReport, runScaleBenchmark } from "./run.ts";

/**
 * Misure di scala su qualche migliaio di documenti.
 *
 *   # corpus sintetico (3000 documenti), modelli finti: misura database, ricerca, permessi e pipeline
 *   MODELS_FAKE=1 pnpm --filter @sb/worker scale -- --documents 3000 --out ../../evals/results/scala.json
 *   # documenti reali da una cartella (prima sottocartella = space), con i modelli configurati
 *   pnpm --filter @sb/worker scale -- --dir /percorso/documenti --out ../../evals/results/scala-reale.json
 *
 * Usa APP_DATABASE_URL e le stesse variabili del worker (modelli, FOLDER_SPLIT_*, FACTCHECK_*). Ogni esecuzione
 * crea una nuova organizzazione di prova: meglio un database dedicato. Con --owner-url (proprietario dello
 * schema) crea prima gli indici HNSW per le dimensioni degli embedding, se mancano.
 */
const { values } = parseArgs({
  options: {
    documents: { type: "string", default: "3000" },
    dir: { type: "string" },
    chars: { type: "string", default: "4000" },
    users: { type: "string", default: "50" },
    workers: { type: "string", default: "8" },
    queries: { type: "string", default: "300" },
    concurrency: { type: "string", default: "8" },
    asks: { type: "string", default: "30" },
    verify: { type: "string", default: "50" },
    label: { type: "string" },
    out: { type: "string" },
    "owner-url": { type: "string" },
  },
});

const url = process.env.APP_DATABASE_URL;
if (!url) throw new Error("APP_DATABASE_URL non impostata");
const { db, pool } = createDb(url, { max: Number(values.workers) + Number(values.concurrency) + 4 });
try {
  const gateway = createGateway(db);
  if (values["owner-url"]) await ensureEmbeddingIndex(values["owner-url"], gateway.embeddingDimensions);
  const docs = values.dir
    ? await corpusFromDirectory(values.dir, Number(values.documents))
    : syntheticCorpus(Number(values.documents), { chars: Number(values.chars) });
  if (!docs.length) throw new Error("nessun documento da misurare");
  console.log(`misure su ${docs.length} documenti${values.dir ? ` da ${values.dir}` : " sintetici"}...`);
  const report = await runScaleBenchmark(db, gateway, docs, {
    label: values.label,
    users: Number(values.users),
    workers: Number(values.workers),
    indexingConcurrency: Number(process.env.INDEXING_CONCURRENCY ?? 4),
    queries: Number(values.queries),
    searchConcurrency: Number(values.concurrency),
    asks: Number(values.asks),
    verify: Number(values.verify),
    split: splitOptionsFromEnv(),
    thresholds: thresholdsFromEnv(),
    log: (m) => console.log(`  ${m}`),
  });
  await gateway.drainShadows();
  if (values.out) {
    await mkdir(dirname(values.out), { recursive: true });
    await writeFile(values.out, JSON.stringify(report, null, 2) + "\n");
    console.log(`report salvato in ${values.out}`);
  }
  console.log(`\n${formatScaleReport(report)}`);
} finally {
  await pool.end();
}
