import { z } from "zod";
import { refreshEffectiveRead, withOrg, type Db } from "@sb/db";

/** Nomi delle code. Le fasi successive aggiungeranno ingest, parsing, riassunti e fact checking. */
export const QUEUES = {
  refreshPermissions: "permissions.refresh",
} as const;

export const refreshPermissionsSchema = z.object({
  orgId: z.uuid(),
  /** Se assente, ricalcola tutta l'organizzazione. */
  documentIds: z.array(z.uuid()).optional(),
});
export type RefreshPermissionsJob = z.infer<typeof refreshPermissionsSchema>;

/** Ricalcola effective_read dopo modifiche a ACL, gruppi, utenti, cartelle o documenti. */
export async function handleRefreshPermissions(db: Db, data: unknown) {
  const job = refreshPermissionsSchema.parse(data);
  return withOrg(db, job.orgId, (tx) => refreshEffectiveRead(tx, { documentIds: job.documentIds }));
}
