import { and, desc, eq, isNull, lt, sql } from "drizzle-orm";
import { withOrg, type Db, type Tx } from "../client.ts";
import { currentOrgId } from "../client.ts";
import { modelCall, modelRoute, modelShadowSample } from "../schema.ts";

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
  variant?: string;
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

// ---------------------------------------------------------------------------
// Prove di modelli di terze parti: esecuzione shadow e confronto
// ---------------------------------------------------------------------------

export interface ShadowSampleRow {
  orgId: string;
  task: string;
  subject?: string;
  kind: "text" | "json" | "decision";
  request: Record<string, unknown>;
  primary: { provider: string; model: string; output: unknown; durationMs: number; costUsd: number };
  candidate: { provider: string; model: string; output: unknown; error?: string; durationMs: number; costUsd: number };
}

/** Salva una coppia principale-candidato dell'esecuzione shadow, con un primo confronto calcolato. */
export async function recordShadowSample(db: Db, s: ShadowSampleRow, comparison?: Record<string, unknown>): Promise<void> {
  await withOrg(db, s.orgId, (tx) =>
    tx.insert(modelShadowSample).values({
      orgId: s.orgId,
      task: s.task,
      subject: s.subject ?? null,
      kind: s.kind,
      request: s.request,
      primaryProvider: s.primary.provider,
      primaryModel: s.primary.model,
      primaryOutput: (s.primary.output ?? null) as never,
      primaryMs: Math.round(s.primary.durationMs),
      primaryCostUsd: s.primary.costUsd,
      candidateProvider: s.candidate.provider,
      candidateModel: s.candidate.model,
      candidateOutput: (s.candidate.output ?? null) as never,
      candidateError: s.candidate.error ?? null,
      candidateMs: Math.round(s.candidate.durationMs),
      candidateCostUsd: s.candidate.costUsd,
      comparison: comparison ?? null,
    }),
  );
}

/** Campioni shadow di un compito, i più recenti prima; `uncompared` per quelli ancora da confrontare. */
export async function listShadowSamples(
  tx: Tx,
  options: { task?: string; candidateModel?: string; uncompared?: boolean; limit?: number } = {},
) {
  return tx
    .select()
    .from(modelShadowSample)
    .where(
      and(
        options.task ? eq(modelShadowSample.task, options.task) : undefined,
        options.candidateModel ? eq(modelShadowSample.candidateModel, options.candidateModel) : undefined,
        options.uncompared ? isNull(modelShadowSample.comparison) : undefined,
      ),
    )
    .orderBy(desc(modelShadowSample.createdAt))
    .limit(Math.min(options.limit ?? 200, 2000));
}

export async function setShadowComparison(tx: Tx, id: string, comparison: Record<string, unknown>): Promise<void> {
  await tx.update(modelShadowSample).set({ comparison }).where(eq(modelShadowSample.id, id));
}

/** Cancella i campioni più vecchi di `days` giorni: contengono testo dei documenti. */
export async function purgeShadowSamples(tx: Tx, days: number): Promise<number> {
  const res = await tx
    .delete(modelShadowSample)
    .where(lt(modelShadowSample.createdAt, sql`now() - make_interval(days => ${days})`))
    .returning({ id: modelShadowSample.id });
  return res.length;
}

export interface ModelReportRow {
  task: string;
  provider: string;
  model: string;
  variant: string;
  calls: number;
  failed: number;
  avgMs: number;
  p95Ms: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Confronto dei modelli sul traffico reale degli ultimi `days` giorni: per compito, modello e ruolo (principale,
 * riserva, candidato, shadow) chiamate, errori, latenza, costo; per le risposte in chat anche il giudizio degli
 * utenti; per lo shadow l'accordo con il principale.
 */
export async function modelReport(tx: Tx, days: number) {
  const calls = await tx.execute<{
    task: string;
    provider: string;
    model: string;
    variant: string;
    calls: number;
    failed: number;
    avg_ms: number;
    p95_ms: number;
    cost: string;
    input_tokens: string;
    output_tokens: string;
  }>(sql`
    select task, provider, model, variant, count(*)::int as calls, count(*) filter (where not ok)::int as failed,
      coalesce(avg(duration_ms), 0)::float as avg_ms,
      coalesce(percentile_cont(0.95) within group (order by duration_ms), 0)::float as p95_ms,
      coalesce(sum(cost_usd), 0)::text as cost, coalesce(sum(input_tokens), 0)::text as input_tokens,
      coalesce(sum(output_tokens), 0)::text as output_tokens
    from model_call
    where created_at > now() - make_interval(days => ${days})
    group by task, provider, model, variant
    order by task, variant, model`);
  const feedback = await tx.execute<{ model: string; answers: number; up: number; down: number; not_found: number }>(sql`
    select coalesce(model, '') as model, count(*)::int as answers,
      count(*) filter (where feedback = 'up')::int as up, count(*) filter (where feedback = 'down')::int as down,
      count(*) filter (where found = false)::int as not_found
    from chat_message
    where role = 'assistant' and created_at > now() - make_interval(days => ${days})
    group by 1 order by 1`);
  const shadow = await tx.execute<{
    task: string;
    primary_model: string;
    candidate_model: string;
    samples: number;
    candidate_errors: number;
    compared: number;
    agree: number;
    candidate_better: number;
    primary_better: number;
    avg_primary_ms: number;
    avg_candidate_ms: number;
    primary_cost: string;
    candidate_cost: string;
  }>(sql`
    select task, primary_model, candidate_model, count(*)::int as samples,
      count(*) filter (where candidate_error is not null)::int as candidate_errors,
      count(*) filter (where comparison is not null)::int as compared,
      count(*) filter (where (comparison->>'agree')::boolean)::int as agree,
      count(*) filter (where comparison->>'preferred' = 'candidate')::int as candidate_better,
      count(*) filter (where comparison->>'preferred' = 'primary')::int as primary_better,
      avg(primary_ms)::float as avg_primary_ms, avg(candidate_ms)::float as avg_candidate_ms,
      sum(primary_cost_usd)::text as primary_cost, sum(candidate_cost_usd)::text as candidate_cost
    from model_shadow_sample
    where created_at > now() - make_interval(days => ${days})
    group by task, primary_model, candidate_model
    order by task, candidate_model`);
  return {
    days,
    calls: calls.rows.map(
      (r): ModelReportRow => ({
        task: r.task,
        provider: r.provider,
        model: r.model,
        variant: r.variant,
        calls: r.calls,
        failed: r.failed,
        avgMs: Math.round(r.avg_ms),
        p95Ms: Math.round(r.p95_ms),
        costUsd: Number(Number(r.cost).toFixed(6)),
        inputTokens: Number(r.input_tokens),
        outputTokens: Number(r.output_tokens),
      }),
    ),
    chatFeedback: feedback.rows.map((r) => ({ model: r.model, answers: r.answers, up: r.up, down: r.down, notFound: r.not_found })),
    shadow: shadow.rows.map((r) => ({
      task: r.task,
      primaryModel: r.primary_model,
      candidateModel: r.candidate_model,
      samples: r.samples,
      candidateErrors: r.candidate_errors,
      compared: r.compared,
      agreeRate: r.compared ? Math.round((r.agree / r.compared) * 1000) / 1000 : null,
      candidateBetter: r.candidate_better,
      primaryBetter: r.primary_better,
      avgPrimaryMs: Math.round(r.avg_primary_ms),
      avgCandidateMs: Math.round(r.avg_candidate_ms),
      primaryCostUsd: Number(Number(r.primary_cost).toFixed(6)),
      candidateCostUsd: Number(Number(r.candidate_cost).toFixed(6)),
    })),
  };
}
