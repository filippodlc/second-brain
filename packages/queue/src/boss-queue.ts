import type { PgBoss } from "pg-boss";
import { folderKey, QUEUES, type JobQueue } from "./queues.ts";

/**
 * Code su pg-boss con politica "stately": per ogni chiave al massimo un job in attesa e uno attivo.
 * - document.index: chiave = documento; un nuovo caricamento durante l'elaborazione resta in coda una volta sola.
 * - concept.verify: chiave = concept; il job verifica sempre la versione corrente, quindi più richieste ravvicinate
 *   per lo stesso concept bastano una volta.
 * - folder.split: chiave = cartella; una divisione alla volta per cartella.
 * - folder.summarize: chiave = cartella, partenza ritardata di `debounceSeconds`: le richieste che arrivano
 *   mentre un job è in attesa confluiscono in quello, così 500 file caricati insieme producono poche rigenerazioni.
 */
export async function createBossQueue(boss: PgBoss, options: { debounceSeconds: number }): Promise<JobQueue> {
  const retry = { retryLimit: 3, retryDelay: 30, retryBackoff: true };
  await boss.createQueue(QUEUES.indexDocument, { policy: "stately", ...retry });
  await boss.createQueue(QUEUES.summarizeFolder, { policy: "stately", ...retry });
  await boss.createQueue(QUEUES.verifyConcept, { policy: "stately", ...retry });
  await boss.createQueue(QUEUES.splitFolder, { policy: "stately", ...retry });
  return {
    async indexDocument(job) {
      await boss.send(QUEUES.indexDocument, job, { singletonKey: job.documentId });
    },
    async verifyConcept(job) {
      await boss.send(QUEUES.verifyConcept, job, { singletonKey: job.conceptId });
    },
    async splitFolder(job) {
      await boss.send(QUEUES.splitFolder, job, { singletonKey: folderKey(job) });
    },
    async summarizeFolder(job) {
      await boss.send(QUEUES.summarizeFolder, job, {
        singletonKey: folderKey(job),
        startAfter: options.debounceSeconds,
      });
    },
  };
}
