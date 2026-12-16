import { listOrgIds, scanStaleConcepts, withOrg, type Db, type StaleScanResult } from "@sb/db";
import { staleScanSchema } from "@sb/queue";

export interface StaleScanDeps {
  db: Db;
  /** Scadenza predefinita in giorni per i concept senza stale_after (CONCEPT_STALE_DAYS); assente = solo stale_after. */
  defaultDays?: number;
  /** Accoda la scansione di una singola organizzazione. */
  enqueue: (orgId: string) => Promise<void>;
}

/**
 * Job concepts.stale_scan (pianificato, di default ogni giorno): senza orgId accoda una scansione per ogni
 * organizzazione; con orgId segna i concept scaduti e avvisa i responsabili.
 */
export async function handleStaleScan(
  deps: StaleScanDeps,
  data: unknown,
): Promise<{ fanout: number } | ({ orgId: string } & Pick<StaleScanResult, "cleared"> & { marked: number })> {
  const job = staleScanSchema.parse(data ?? {});
  if (!job.orgId) {
    const orgs = await listOrgIds(deps.db);
    for (const orgId of orgs) await deps.enqueue(orgId);
    return { fanout: orgs.length };
  }
  const res = await withOrg(deps.db, job.orgId, (tx) => scanStaleConcepts(tx, { defaultDays: deps.defaultDays }));
  return { orgId: job.orgId, marked: res.marked.length, cleared: res.cleared };
}
