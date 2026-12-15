import { PgBoss } from "pg-boss";
import { createDb } from "@sb/db";
import { handleRefreshPermissions, QUEUES } from "./jobs.ts";

const appUrl = process.env.APP_DATABASE_URL;
// pg-boss crea il proprio schema: serve un ruolo con il permesso CREATE sul database
const queueUrl = process.env.QUEUE_DATABASE_URL ?? process.env.DATABASE_URL;
if (!appUrl || !queueUrl) throw new Error("APP_DATABASE_URL e QUEUE_DATABASE_URL (o DATABASE_URL) sono obbligatorie");

const { db, pool } = createDb(appUrl);
const boss = new PgBoss(queueUrl);
boss.on("error", (err) => console.error("pg-boss", err));

await boss.start();
await boss.createQueue(QUEUES.refreshPermissions);
await boss.work(QUEUES.refreshPermissions, async (jobs) => {
  for (const job of jobs) {
    const res = await handleRefreshPermissions(db, job.data);
    console.log(`permessi ricalcolati (${res.rows} righe) per il job ${job.id}`);
  }
});
console.log("worker avviato");

const shutdown = async () => {
  await boss.stop({ graceful: true });
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
