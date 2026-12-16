import { compareShadowSample } from "@sb/answering";
import { listOrgIds, listShadowSamples, purgeShadowSamples, setShadowComparison, withOrg, type Db } from "@sb/db";
import { mapConcurrent, type ModelGateway } from "@sb/models";
import { shadowCompareSchema } from "@sb/queue";

export interface ShadowCompareDeps {
  db: Db;
  gateway: ModelGateway;
  /** Giorni di conservazione dei campioni (SHADOW_RETENTION_DAYS, default 30): contengono testo dei documenti. */
  retentionDays: number;
  /** Campioni confrontati per organizzazione a ogni esecuzione. */
  batch?: number;
  concurrency?: number;
  enqueue: (orgId: string) => Promise<void>;
}

/**
 * Job models.shadow_compare (pianificato, di default ogni ora): senza orgId accoda un confronto per ogni
 * organizzazione; con orgId confronta i campioni shadow non ancora confrontati (le risposte testuali con il
 * giudice fisso eval_judge) e cancella quelli scaduti.
 */
export async function handleShadowCompare(
  deps: ShadowCompareDeps,
  data: unknown,
): Promise<{ fanout: number } | { orgId: string; compared: number; failed: number; purged: number }> {
  const job = shadowCompareSchema.parse(data ?? {});
  if (!job.orgId) {
    const orgs = await listOrgIds(deps.db);
    for (const orgId of orgs) await deps.enqueue(orgId);
    return { fanout: orgs.length };
  }
  const orgId = job.orgId;
  const purged = await withOrg(deps.db, orgId, (tx) => purgeShadowSamples(tx, deps.retentionDays));
  const samples = await withOrg(deps.db, orgId, (tx) => listShadowSamples(tx, { uncompared: true, limit: deps.batch ?? 100 }));
  let failed = 0;
  const results = await mapConcurrent(samples, deps.concurrency ?? 2, async (s) => {
    try {
      return {
        id: s.id,
        comparison: await compareShadowSample(deps.gateway, { orgId, subject: `shadow:${s.id}` }, {
          id: s.id,
          task: s.task,
          kind: s.kind as "text" | "json" | "decision",
          request: s.request,
          primaryOutput: s.primaryOutput,
          candidateOutput: s.candidateOutput,
          candidateError: s.candidateError,
        }),
      };
    } catch (e) {
      failed++;
      console.warn(`confronto shadow ${s.id} non riuscito`, e instanceof Error ? e.message : e);
      return null;
    }
  });
  const done = results.filter((r) => r !== null);
  if (done.length) {
    await withOrg(deps.db, orgId, async (tx) => {
      for (const r of done) await setShadowComparison(tx, r.id, r.comparison);
    });
  }
  return { orgId, compared: done.length, failed, purged };
}
