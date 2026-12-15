import { eq } from "drizzle-orm";
import { withOrg, type Db, type Tx } from "../client.ts";
import { currentOrgId } from "../client.ts";
import { modelCall, modelRoute } from "../schema.ts";

export interface ModelCallRow {
  orgId: string;
  task: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  subject?: string;
}

/** Registra una chiamata a un modello nella tabella model_call dell'organizzazione. */
export async function recordModelCall(db: Db, row: ModelCallRow): Promise<void> {
  await withOrg(db, row.orgId, (tx) => tx.insert(modelCall).values(row));
}

/** Rotte personalizzate dell'organizzazione corrente, per compito (JSON da validare con lo schema delle rotte). */
export async function loadModelRoutes(tx: Tx): Promise<Record<string, unknown>> {
  const rows = await tx.select().from(modelRoute);
  return Object.fromEntries(rows.map((r) => [r.task, r.route]));
}

export async function setModelRoute(tx: Tx, task: string, route: Record<string, unknown> | null): Promise<void> {
  if (route === null) {
    await tx.delete(modelRoute).where(eq(modelRoute.task, task));
    return;
  }
  const orgId = await currentOrgId(tx);
  await tx
    .insert(modelRoute)
    .values({ orgId, task, route })
    .onConflictDoUpdate({ target: [modelRoute.orgId, modelRoute.task], set: { route } });
}
