import { PgBoss } from "pg-boss";
import { createDb } from "@sb/db";
import { createBossQueue } from "@sb/queue";
import { createFactcheckDeps, createGateway, createIndexingDeps } from "./deps.ts";
import { handleVerifyConcept } from "./factcheck.ts";
import { handleIndexDocument, handleSummarizeFolder } from "./indexing.ts";
import { handleRefreshPermissions, QUEUES } from "./jobs.ts";
import { handleShadowCompare } from "./shadow.ts";
import { handleSplitFolder } from "./split.ts";
import { handleStaleScan } from "./stale.ts";

const appUrl = process.env.APP_DATABASE_URL;
// pg-boss crea il proprio schema: serve un ruolo con il permesso CREATE sul database
const queueUrl = process.env.QUEUE_DATABASE_URL ?? process.env.DATABASE_URL;
if (!appUrl || !queueUrl) throw new Error("APP_DATABASE_URL e QUEUE_DATABASE_URL (o DATABASE_URL) sono obbligatorie");

const { db, pool } = createDb(appUrl);
const boss = new PgBoss(queueUrl);
boss.on("error", (err) => console.error("pg-boss", err));

await boss.start();
await boss.createQueue(QUEUES.refreshPermissions);
const queue = await createBossQueue(boss, { debounceSeconds: Number(process.env.INDEX_DEBOUNCE_SECONDS ?? 120) });
const gateway = createGateway(db);
const deps = createIndexingDeps(db, queue, process.env, gateway);
const factcheckDeps = createFactcheckDeps(db, gateway);

// documenti in parallelo: più processi worker, e più job per processo
const localConcurrency = Number(process.env.WORKER_DOCUMENT_CONCURRENCY ?? 2);

await boss.work(QUEUES.refreshPermissions, async (jobs) => {
  for (const job of jobs) {
    const res = await handleRefreshPermissions(db, job.data);
    console.log(`permessi ricalcolati (${res.rows} righe) per il job ${job.id}`);
  }
});
await boss.work(QUEUES.indexDocument, { localConcurrency }, async ([job]) => {
  const res = await handleIndexDocument(deps, job!.data);
  console.log(`document.index ${job!.id}:`, JSON.stringify(res));
  return res;
});
await boss.work(QUEUES.summarizeFolder, { localConcurrency }, async ([job]) => {
  const res = await handleSummarizeFolder(deps, job!.data);
  console.log(`folder.summarize ${job!.id}:`, JSON.stringify(res));
  return res;
});
await boss.work(QUEUES.splitFolder, async ([job]) => {
  const res = await handleSplitFolder(deps, job!.data);
  console.log(`folder.split ${job!.id}:`, JSON.stringify(res));
  return res;
});
await boss.work(QUEUES.verifyConcept, { localConcurrency }, async ([job]) => {
  const res = await handleVerifyConcept(factcheckDeps, job!.data);
  console.log(`concept.verify ${job!.id}:`, JSON.stringify(res));
  return res;
});
// revisione periodica dei concept scaduti: una scansione pianificata che si divide per organizzazione
await boss.createQueue(QUEUES.staleScan, { policy: "stately" });
await boss.schedule(QUEUES.staleScan, process.env.STALE_SCAN_CRON ?? "0 6 * * *", {}, { tz: process.env.STALE_SCAN_TZ ?? "Europe/Rome", singletonKey: "all" });
const staleDeps = {
  db,
  defaultDays: process.env.CONCEPT_STALE_DAYS ? Number(process.env.CONCEPT_STALE_DAYS) : undefined,
  enqueue: async (orgId: string) => {
    await boss.send(QUEUES.staleScan, { orgId }, { singletonKey: orgId });
  },
};
await boss.work(QUEUES.staleScan, async (jobs) => {
  for (const job of jobs) console.log(`concepts.stale_scan ${job.id}:`, JSON.stringify(await handleStaleScan(staleDeps, job.data)));
});
// confronto dei campioni dell'esecuzione shadow (modelli candidati) e pulizia di quelli scaduti
await boss.createQueue(QUEUES.shadowCompare, { policy: "stately" });
await boss.schedule(QUEUES.shadowCompare, process.env.SHADOW_COMPARE_CRON ?? "15 * * * *", {}, { tz: process.env.STALE_SCAN_TZ ?? "Europe/Rome", singletonKey: "all" });
const shadowDeps = {
  db,
  gateway,
  retentionDays: Number(process.env.SHADOW_RETENTION_DAYS ?? 30),
  enqueue: async (orgId: string) => {
    await boss.send(QUEUES.shadowCompare, { orgId }, { singletonKey: orgId });
  },
};
await boss.work(QUEUES.shadowCompare, async (jobs) => {
  for (const job of jobs) console.log(`models.shadow_compare ${job.id}:`, JSON.stringify(await handleShadowCompare(shadowDeps, job.data)));
});
console.log("worker avviato");

const shutdown = async () => {
  await boss.stop({ graceful: true });
  await gateway.drainShadows();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
