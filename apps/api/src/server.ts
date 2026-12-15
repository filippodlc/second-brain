import { serve } from "@hono/node-server";
import { PgBoss } from "pg-boss";
import { createGateway } from "@sb/answering";
import { createDb } from "@sb/db";
import type { ModelGateway } from "@sb/models";
import { createBossQueue } from "@sb/queue";
import { createStorageFromEnv } from "@sb/storage";
import { createApp, devHeaderAuth, type Authenticate } from "./app.ts";

const url = process.env.APP_DATABASE_URL;
if (!url) throw new Error("APP_DATABASE_URL non impostata");

const authMode = process.env.AUTH_MODE ?? "none";
const authenticate: Authenticate = authMode === "dev-headers" ? devHeaderAuth : async () => null;
if (authMode === "dev-headers") console.warn("AUTH_MODE=dev-headers: autenticazione di sviluppo, non usarla in produzione");

const { db } = createDb(url);

// caricamento dei documenti: storage dei file e coda verso il worker
let uploads: Pick<Parameters<typeof createApp>[0], "storage" | "queue"> = {};
const queueUrl = process.env.QUEUE_DATABASE_URL ?? process.env.DATABASE_URL;
if (process.env.STORAGE_DIR && queueUrl) {
  const boss = new PgBoss(queueUrl);
  boss.on("error", (err) => console.error("pg-boss", err));
  await boss.start();
  const queue = await createBossQueue(boss, { debounceSeconds: Number(process.env.INDEX_DEBOUNCE_SECONDS ?? 120) });
  uploads = { storage: createStorageFromEnv(), queue };
} else {
  console.warn("STORAGE_DIR o DATABASE_URL non impostate: caricamento dei documenti disattivato");
}

// ricerca e risposte: servono i modelli (almeno quello di embedding e quello della chat)
let gateway: ModelGateway | undefined;
try {
  gateway = createGateway(db);
} catch (e) {
  console.warn("modelli non configurati: ricerca e risposte disattivate", e instanceof Error ? e.message : e);
}

const port = Number(process.env.API_PORT ?? 3001);
serve({
  fetch: createApp({
    db,
    authenticate,
    ...uploads,
    gateway,
    maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES ?? 50 * 1024 * 1024),
    synthesisThreshold: process.env.ROUTING_SYNTHESIS_THRESHOLD ? Number(process.env.ROUTING_SYNTHESIS_THRESHOLD) : undefined,
  }).fetch,
  port,
});
console.log(`API in ascolto su :${port}`);
